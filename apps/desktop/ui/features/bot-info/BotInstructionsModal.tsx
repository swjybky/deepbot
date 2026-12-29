import { effect, signal, Text, untracked, View, windowSize } from "nsh";
import { Button, Modal, ModalFooter, ModalHeader } from "../../components";
import type { RuntimeBot } from "../../state/runtime";
import { MultilineField } from "./MultilineField";

const tabular = { fontVariant: "tabular-nums" } as const;

export function BotInstructionsModal(props: {
  open: boolean;
  bot: RuntimeBot | undefined;
  onSave: (instructions: string) => void;
  onClose: () => void;
}) {
  const draft = signal("");
  let openedForBotId = "";

  effect(() => {
    if (!props.open || !props.bot) {
      openedForBotId = "";
      return;
    }
    if (props.bot.id !== openedForBotId) {
      openedForBotId = props.bot.id;
      const initial = props.bot.instructions ?? "";
      untracked(() => draft.set(initial));
    }
  });

  const charCount = () => Array.from(draft().trim()).length;

  const save = () => {
    const next = draft().trim();
    if (props.bot && next !== (props.bot.instructions ?? "")) {
      props.onSave(next);
    }
    props.onClose();
  };

  return (
    <Modal
      open={props.open && !!props.bot}
      onClose={props.onClose}
      width={Math.min(620, windowSize().width - 32)}
      height={Math.min(480, windowSize().height - 32)}
      feedbackWithinCard
      testID="bot-instructions-modal"
    >
      <ModalHeader title={`${props.bot?.name ?? ""} · 人设与工作要求`} onClose={props.onClose} />
      <View class="min-h-0 flex-1 gap-2.5 px-6 py-4">
        <Text class="text-caption text-muted-foreground">
          描述这个 Bot 的专长定位、工作流程、输出风格与行为边界
        </Text>
        <View class="min-h-0 flex-1">
          <MultilineField
            value={draft()}
            onChange={(value) => draft.set(value)}
            autoFocus
            placeholder="例如：你是负责代码评审与架构重构的工程师，先给结论再给最小改动方案…"
            accessibilityLabel="人设与工作要求"
            minHeight={240}
            maxHeight={300}
            testID="bot-config-instructions-input"
          />
        </View>
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-caption text-faint-foreground">支持多行段落，清空保存可清除人设</Text>
          <Text style={tabular} class="text-caption text-muted-foreground" testID="bot-config-instructions-count">
            {`${charCount()} 字`}
          </Text>
        </View>
      </View>
      <ModalFooter>
        <Button label="取消" onPress={props.onClose} testID="bot-config-instructions-cancel" />
        <Button label="保存人设" variant="primary" onPress={save} testID="bot-config-instructions-save" />
      </ModalFooter>
    </Modal>
  );
}
