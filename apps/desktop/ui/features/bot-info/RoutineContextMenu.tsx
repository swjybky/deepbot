import { View, type JSX } from "nsh";
import { AlertDialog } from "nsh/base";
import { Menu } from "nsh/desktop";
import { command } from "../../state/runtime";
import { duringNativeModal } from "../../state/ui";

async function confirmRoutineDeletion(botId: string, routineId: string, name: string) {
  const result = await duringNativeModal(() => AlertDialog.show({
    title: "删除例行",
    description: `删除「${name}」后无法恢复，也不会再触发。已生成的事项和历史会保留`,
    actions: [{ id: "cancel", label: "取消", role: "cancel" }, { id: "delete", label: "删除", role: "destructive" }],
  }));
  if (result.action === "delete") command({ type: "routine.delete", botId, routineId });
}

export function RoutineContextMenu(props: { botId: string; routineId: string; name: string; testID: string; children: JSX.Element }) {
  return <View testID={props.testID} onContextMenu={(e) => {
    const { botId, routineId, name } = props;
    void Menu.popup([{ label: "删除", onSelect: () => void confirmRoutineDeletion(botId, routineId, name) }], e.pagePosition);
  }}>{props.children}</View>;
}
