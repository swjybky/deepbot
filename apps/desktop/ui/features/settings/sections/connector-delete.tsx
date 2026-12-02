import { effect, signal, untracked, type JSX } from "nsh";
import { AlertDialog } from "nsh/base";
import { Button } from "../../../components";
import { notify } from "../../../state/feedback";
import { canSend, command, requestStatus, type ConnectorStatus } from "../../../state/runtime";

export type ConnectorDeleteAction = (connector: () => ConnectorStatus | undefined) => JSX.Element;

export function createConnectorDeleteAction(): ConnectorDeleteAction {
  const deleting = signal<{ id: string; label: string } | null>(null);
  const disabled = () => !canSend() || deleting() !== null;
  const remove = async (connector: ConnectorStatus) => {
    if (disabled()) return;
    const kind = connector.mcp ? "mcp" : "executor";
    const label = kind === "mcp" ? "工具" : "执行器";
    deleting.set({ id: "", label });
    try {
      const result = await AlertDialog.show({
        title: `删除${label}`,
        description: kind === "mcp"
          ? `删除「${connector.name}」会移除已保存的凭据和 Bot 授权`
          : `删除「${connector.name}」会移除已保存的凭据、派工关联和审批，停止在 DeepBot 中追踪未结束的事项。历史记录会保留`,
        actions: [{ id: "cancel", label: "取消", role: "cancel" }, { id: "delete", label: "删除", role: "destructive" }],
      });
      if (result.action === "delete" && canSend()) {
        deleting.set({ id: command({ type: "connector.delete", connectorId: connector.id, kind }), label });
      }
    } finally {
      if (deleting()?.id === "") deleting.set(null);
    }
  };

  effect(() => {
    const pending = deleting();
    if (!pending?.id) return;
    const status = requestStatus(pending.id)?.status;
    if (status === "succeeded" || status === "failed") untracked(() => {
      if (status === "succeeded") notify("success", `${pending.label}已删除`, pending.id);
      deleting.set(null);
    });
  });

  return connector => <If when={connector()?.removable && !connector()?.builtin}>
    <Button size="sm" variant="ghost" label="删除" accessibilityLabel={`删除 ${connector()?.name ?? ""}`}
      disabled={disabled()} testID={`connection-delete-${connector()?.id ?? ""}`} onPress={() => {
        const target = connector();
        if (target) void remove(target);
      }} />
  </If>;
}
