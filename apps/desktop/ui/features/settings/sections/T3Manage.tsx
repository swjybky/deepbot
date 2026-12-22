import { Text, View } from "nsh";
import { AutoField, Button, Group, ListRow, SectionLabel, SelectField, StatusDot } from "../../../components";
import { createCommandAction } from "../../../state/command-action";
import { canSend, command, type ConnectorStatus, type T3RuntimeMode } from "../../../state/runtime";

const t3Modes = [
  { value: "full-access", title: "完全访问" },
  { value: "auto", title: "自动" },
  { value: "auto-accept-edits", title: "自动批准编辑" },
  { value: "approval-required", title: "逐次审批" },
] satisfies { value: T3RuntimeMode; title: string }[];
export const t3ModeLabel = (mode: T3RuntimeMode) => t3Modes.find(option => option.value === mode)?.title ?? mode;

/** What can be changed once T3 Code is connected. Every change applies at once, like the other settings. */
export function T3Manage(props: { connector: ConnectorStatus; onClose: () => void }) {
  const t3 = () => props.connector.t3;
  const remote = () => props.connector.remoteT3;
  const mode = () => t3()?.runtimeMode ?? "full-access";
  const granted = () => t3()?.grantedMode;
  const action = createCommandAction<string>({ successMessage: message => message });
  const busy = () => !canSend() || action.pending();
  const save = (change: { name?: string; runtimeMode?: T3RuntimeMode }) => {
    if (!busy()) action.track(command({ type: "connector.t3.save", connectorId: props.connector.id, ...change }), "已保存");
  };
  const connect = (enabled: boolean) => {
    if (!busy()) action.track(command({ type: "connector.t3.connect", connectorId: props.connector.id, enabled }), enabled ? "执行器已重连" : "执行器已断开");
  };

  return <>
    <SectionLabel title={`管理 ${props.connector.name}`} first />
    <Group testID="t3-manage">
      <If when={!!remote()}>
        <ListRow title="名称" description="派活时用这个名字指定它" trailing={<View class="w-56">
          <AutoField hideLabel label="执行器名称" value={props.connector.name} identity={props.connector.id}
            validate={name => name.length <= 80} onCommit={name => save({ name })} testID="t3-manage-name" />
        </View>} />
      </If>
      <ListRow title="新派工权限"
        description={granted() && granted() !== mode() ? `T3 Code 当前授权：${t3ModeLabel(granted()!)}` : "T3 Code 做新事项时能自动执行到哪一步"}
        trailing={<SelectField accessibilityLabel="新派工权限" options={t3Modes} value={mode()} disabled={busy()}
          onChange={value => save({ runtimeMode: value as T3RuntimeMode })} testID="t3-manage-mode" />} />
      <ListRow title="在 DeepBot 审批" testID="t3-approval-status"
        description={t3()?.approvalAvailable ? "已连接，T3 Code 的权限请求会显示在对话里" : t3()?.approvalReason ?? (remote() ? "局域网 HTTP 连接不传审批，请到那台电脑的 T3 Code 里处理" : "未连接，返回后点「一键接入」就能补上")}
        trailing={<StatusDot online={!!t3()?.approvalAvailable} />} />
      <ListRow title="连接地址" singleLineDescription
        description={remote()?.url ?? (t3()?.localPort ? `本机端口 ${t3()!.localPort}` : "本机")}
        trailing={remote()
          ? <Button size="sm" label={remote()!.enabled ? "断开" : "重连"} disabled={busy()} onPress={() => connect(!remote()!.enabled)} testID="t3-manage-connect" />
          : undefined} />
    </Group>
    <Text class="text-caption text-muted-foreground">T3 Code 的授权有效期是 30 天。过期后重新接入一次即可，名称、权限和派工记录都会保留</Text>
    <View class="flex-row"><Button label="返回" onPress={props.onClose} testID="t3-manage-close" /></View>
  </>;
}
