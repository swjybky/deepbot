import { computed, Scroll, signal, View, windowSize, type ViewProps } from "nsh";
import type { BotAgentConfig, ExecutorSettings } from "../../../../../packages/agent/src/protocol";
import {
  BloubPreviewStage,
  BotAvatarEditor,
  BotModelSelector,
  Button,
  createBloubPreviewController,
  DirectionalPane,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  MOTION_MS,
  SegmentedTabs,
  TextField,
  type BotAvatarMode,
} from "../../components";
import { runtime } from "../../state/runtime";
import { createBot } from "../../state/bots";
import { dismissFeedback } from "../../state/feedback";
import { ensureLocalAgentModelsLoaded, localAgentRefreshing, refreshLocalAgentModels } from "../../state/local-agents";
import { closeModal, modal, openBot } from "../../state/ui";
import {
  DEFAULT_BLOUB_COLOR,
  DEFAULT_BLOUB_EXPRESSION,
  DEFAULT_BLOUB_MATERIAL,
  DEFAULT_BLOUB_SHAPE,
  randomBloubAvatar,
  type BloubAvatarPreset,
  type BloubExpressionId,
  type BloubPhase1MaterialId,
  type BloubShapeId,
} from "../../theme/avatar";
import { ImportBot } from "./ImportBot";

const tabs = [
  { value: "create", label: "创建新 Bot", testID: "create-bot-tab-create" },
  { value: "import", label: "导入 Bot", testID: "create-bot-tab-import" },
] as const;

/** 创建新 Bot: a name, an interactive Bloub avatar or custom local image, and a theme color. */
export function CreateBotDialog(props: { onLayout?: ViewProps["onLayout"] }) {
  const tab = signal<"create" | "import">("create");
  const open = computed(() => modal() === "createBot");
  const name = signal("");
  const modelConfigId = signal("");
  const agentConfig = signal<BotAgentConfig | undefined>(undefined);
  const thinkingLevel = signal<ExecutorSettings["thinkingLevel"] | undefined>(undefined);
  const selectedModel = () => modelConfigId() || runtime().defaultModelConfigId;
  const avatarMode = signal<BotAvatarMode>("builtin");
  const shape = signal<BloubShapeId>(DEFAULT_BLOUB_SHAPE);
  const expression = signal<BloubExpressionId>(DEFAULT_BLOUB_EXPRESSION);
  const material = signal<BloubPhase1MaterialId>(DEFAULT_BLOUB_MATERIAL);
  const avatarImage = signal<string | undefined>(undefined);
  const color = signal<string>(DEFAULT_BLOUB_COLOR);
  const preview = createBloubPreviewController();
  const activeImage = () => (avatarMode() === "image" ? avatarImage() : undefined);
  const canCreate = () => name().trim().length > 0 && (Boolean(agentConfig()) || runtime().modelConfigs.some(c => c.id === selectedModel()));

  const applyRandomize = (next?: BloubAvatarPreset) => {
    const picked = next ?? randomBloubAvatar({
      shape: shape(),
      color: color(),
      expression: expression(),
      material: material(),
    });
    shape.set(picked.shape);
    color.set(picked.color);
    expression.set(picked.expression);
    material.set(picked.material);
    avatarImage.set(undefined);
    avatarMode.set("builtin");
    preview.play("hop");
  };

  const close = () => {
    closeModal();
    tab.set("create");
    name.set("");
    modelConfigId.set("");
    agentConfig.set(undefined);
    thinkingLevel.set(undefined);
    avatarMode.set("builtin");
    shape.set(DEFAULT_BLOUB_SHAPE);
    expression.set(DEFAULT_BLOUB_EXPRESSION);
    material.set(DEFAULT_BLOUB_MATERIAL);
    avatarImage.set(undefined);
    color.set(DEFAULT_BLOUB_COLOR);
    preview.reset();
  };
  const submit = () => {
    if (!canCreate()) return;
    const customImage = activeImage();
    createBot({
      name: name().trim(),
      shape: shape(),
      color: color(),
      avatarExpression: expression(),
      avatarMaterial: material(),
      ...(customImage ? { avatarImage: customImage } : {}),
      modelConfigId: selectedModel(),
      ...(agentConfig() ? { agentConfig: agentConfig()! } : {}),
      ...(thinkingLevel() !== undefined ? { thinkingLevel: thinkingLevel()! } : {}),
    });
    close();
  };

  return (
    <Modal open={open()} onClose={close} width={440} height={Math.min(706, windowSize().height - 28)} feedbackWithinCard testID="create-bot">
      <View class="min-h-0 flex-1" onLayout={props.onLayout}>
      <ModalHeader tabs={<SegmentedTabs items={tabs} value={tab()} align="start" onChange={value => {
        dismissFeedback("import-bot");
        tab.set(value);
      }} />} onClose={close} />
      <DirectionalPane keyValue={tab()} direction={tab() === "import" ? 1 : -1} distance={18} duration={MOTION_MS.desktop.tab} class="min-h-0 flex-1">
      <If when={open() && tab() === "create"}>
      <Scroll class="min-h-0 flex-1">
      <ModalBody>
        <View class="items-center gap-2.5">
          <BloubPreviewStage
            layout="dialog"
            testIdPrefix="create-bot"
            shape={shape()}
            color={color()}
            expression={expression()}
            material={material()}
            image={activeImage()}
            size={88}
            controller={preview}
            onRandomize={() => applyRandomize()}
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
            preview={preview}
            mode={avatarMode()}
            onModeChange={(next) => avatarMode.set(next)}
            shape={shape()}
            onShapeChange={(next) => {
              shape.set(next);
              avatarImage.set(undefined);
              avatarMode.set("builtin");
            }}
            expression={expression()}
            onExpressionChange={(next) => {
              expression.set(next);
              avatarImage.set(undefined);
              avatarMode.set("builtin");
            }}
            material={material()}
            onMaterialChange={(next) => {
              material.set(next);
              avatarImage.set(undefined);
              avatarMode.set("builtin");
            }}
            color={color()}
            onColorChange={(next) => color.set(next)}
            onRandomize={(next) => applyRandomize(next)}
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
