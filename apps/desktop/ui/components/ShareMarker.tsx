import { computed, Text, token, View } from "nsh";
import { Tooltip } from "nsh/base";
import { Icon } from "./Icon";

export function ShareMarker(props: { label: string; testID: string }) {
  const visible = computed(() => !!props.label);
  return <If when={visible()}>
    <View class="shrink-0" testID={props.testID} accessible role="image" accessibilityLabel={props.label}
      tooltip={<Tooltip class="rounded-control border border-edge bg-card px-2 py-1 shadow-popover">
        <Text class="text-caption text-foreground">{props.label}</Text>
      </Tooltip>}>
      <Icon name="users" size={16} color={token("faint-foreground")} />
    </View>
  </If>;
}
