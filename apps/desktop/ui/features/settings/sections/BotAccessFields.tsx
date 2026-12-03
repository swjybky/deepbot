import { Text, View } from "nsh";
import { FormField, MultiSelectField, Switch } from "../../../components";
import type { RuntimeBot } from "../../../state/runtime";

export function formatBotLabel(list: readonly RuntimeBot[], id: string): string {
  const bot = list.find((item) => item.id === id);
  if (!bot) return "已移除的 Bot";
  const duplicate = list.some((item) => item.id !== id && item.name === bot.name);
  return `${bot.name}${bot.hidden ? "（已隐藏）" : ""}${duplicate ? ` · ${id.slice(-8)}` : ""}`;
}

/** Shared "existing bots" multi-select + "default for new bots" switch used by MCP and Skill settings. */
export function BotAccessFields(props: {
  bots: readonly RuntimeBot[];
  options?: readonly string[];
  botIds: readonly string[];
  onBotIdsChange: (next: string[]) => void;
  allowNewBots: boolean;
  onAllowNewBotsChange: (next: boolean) => void;
  fieldLabel: string;
  accessibilityLabel?: string;
  placeholder: string;
  emptyLabel?: string;
  disabled: boolean;
  allowNewDisabled?: boolean;
  botsTestID: string;
  allowNewTestID?: string;
}) {
  return (
    <>
      <FormField label={props.fieldLabel}>
        <MultiSelectField
          options={[...(props.options ?? props.bots.map((bot) => bot.id))]}
          value={[...props.botIds]}
          onChange={props.onBotIdsChange}
          optionLabel={(id) => formatBotLabel(props.bots, id)}
          accessibilityLabel={props.accessibilityLabel ?? props.fieldLabel}
          placeholder={props.placeholder}
          searchLabel="搜索 Bot"
          emptyLabel={props.emptyLabel ?? "暂无匹配的 Bot"}
          selectedLabel={(count) => `已选 ${count} 个 Bot`}
          disabled={props.disabled}
          testID={props.botsTestID}
        />
      </FormField>
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-1 gap-0.5">
          <Text class="text-body text-foreground">新建 Bot 默认可用</Text>
          <Text class="text-caption text-muted-foreground">仅影响之后创建的 Bot</Text>
        </View>
        <Switch
          label="新建 Bot 默认可用"
          checked={props.allowNewBots}
          onChange={props.onAllowNewBotsChange}
          disabled={props.allowNewDisabled ?? props.disabled}
          {...(props.allowNewTestID ? { testID: props.allowNewTestID } : {})}
        />
      </View>
    </>
  );
}
