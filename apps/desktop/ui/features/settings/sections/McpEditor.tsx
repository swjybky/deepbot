import { signal, Text, View } from "nsh";
import { Button, FormField, Group, ListRow, SectionLabel, Switch, TextField } from "../../../components";
import { createCommandAction } from "../../../state/command-action";
import { canSend, command, runtime, type ConnectorStatus } from "../../../state/runtime";
import { BotAccessFields } from "./BotAccessFields";

export function McpEditor(props: { connector: ConnectorStatus | undefined; onClose: () => void }) {
  const name = signal(props.connector?.name ?? "");
  const url = signal("");
  const token = signal("");
  const clearToken = signal(false);
  const botIds = signal([...props.connector?.mcp?.botIds ?? []]);
  const allowNewBots = signal(props.connector?.mcp?.allowNewBots ?? false);
  const action = createCommandAction<"save" | "disconnect" | "reconnect">({
    successMessage: (kind) => kind === "save" ? "工具已保存" : kind === "disconnect" ? "工具已断开" : "工具已重连",
    onSuccess: () => props.onClose(),
  });
  const pending = () => action.pending();
  const canSave = () => canSend() && !pending() && !!name().trim() && (!!props.connector || !!url().trim());
  const bots = () => runtime().bots;
  const close = () => {
    action.dismissFailed();
    props.onClose();
  };
  const save = () => {
    if (!canSave()) return;
    action.track(command({
      type: "connector.mcp.save", name: name().trim(),
      ...(props.connector ? { connectorId: props.connector.id } : {}),
      ...(url().trim() ? { url: url().trim() } : {}),
      ...(clearToken() ? { token: "" } : token().trim() ? { token: token().trim() } : {}),
      access: { botIds: botIds().filter(id => bots().some(bot => bot.id === id)), allowNewBots: allowNewBots() },
    }), "save");
  };
  const connect = (enabled: boolean) => {
    const connector = props.connector;
    if (!connector || !canSend() || pending()) return;
    action.track(
      command({ type: "connector.mcp.connect", connectorId: connector.id, enabled }),
      enabled ? "reconnect" : "disconnect",
    );
  };

  return <>
    <SectionLabel title={props.connector ? "管理工具" : "添加工具"} first />
    <Group>
      <View class="w-full gap-3 px-[18px] py-2.5" testID="mcp-editor">
        <FormField label="名称">
          <TextField value={name()} onChange={value => name.set(value)} accessibilityLabel="工具名称" maxLength={80}
            readonly={pending()} testID="mcp-name" />
        </FormField>
        <If when={props.connector?.mcp?.kind !== "stdio"}>
          <FormField label="HTTP MCP 地址">
            <TextField value={url()} onChange={value => url.set(value)} accessibilityLabel="HTTP MCP 地址"
              placeholder={props.connector ? "留空沿用已保存地址" : "https://服务地址/mcp"}
              readonly={pending()} testID="mcp-url" />
          </FormField>
          <FormField label="Bearer 令牌（选填）">
            <TextField value={token()} onChange={value => token.set(value)} accessibilityLabel="Bearer 令牌"
              placeholder={props.connector?.mcp?.hasCredential ? "留空沿用同一地址的凭据" : "输入令牌"}
              readonly={pending() || clearToken()} masked testID="mcp-token" />
          </FormField>
          <If when={!!props.connector?.mcp?.hasCredential}>
            <ListRow title="移除 Bearer 令牌"
              trailing={<Switch label="移除 Bearer 令牌" checked={clearToken()} onChange={value => clearToken.set(value)} disabled={pending()} />} />
          </If>
        </If>
        <BotAccessFields
          bots={bots()}
          botIds={botIds()}
          onBotIdsChange={value => botIds.set(value)}
          allowNewBots={allowNewBots()}
          onAllowNewBotsChange={value => allowNewBots.set(value)}
          fieldLabel="已有 Bot"
          placeholder="未授权任何 Bot"
          disabled={pending()}
          botsTestID="mcp-bots"
        />
        <Text class="text-caption text-muted-foreground">已授权的 Bot 可使用服务凭据调用工具，操作权限由服务决定</Text>
        <View class="flex-row justify-end gap-2">
          <If when={!!props.connector}>
            <Button size="sm" label={props.connector?.available ? "断开" : "重连"}
              disabled={pending() || !canSend()} onPress={() => connect(!props.connector?.available)} testID="mcp-connect" />
          </If>
          <Button size="sm" label="取消" disabled={pending()} onPress={close} testID="mcp-cancel" />
          <Button size="sm" variant="primary" label={pending() ? "处理中" : props.connector ? "保存" : "添加并连接"}
            disabled={!canSave()} onPress={save} testID="mcp-save" />
        </View>
      </View>
    </Group>
  </>;
}
