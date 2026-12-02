import { Text, View } from "nsh";
import { Icon, IconButton } from "../../components";

export function ChatFileRow(props: { name: string; onRemove?: () => void; disabled?: boolean }) {
  return <View class="max-w-full min-w-0 shrink flex-row items-center gap-2 self-start rounded-control border border-edge bg-card px-2.5 py-1" testID="chat-file">
    <Icon name="file" size={16} />
    <Text class="min-w-0 shrink line-clamp-1 text-label text-foreground">{props.name}</Text>
    <If when={!!props.onRemove}><IconButton icon="close" label={`移除 ${props.name}`} variant="ghost" testID="composer-remove-file"
      disabled={props.disabled ?? false} onPress={() => props.onRemove?.()} /></If>
  </View>;
}
