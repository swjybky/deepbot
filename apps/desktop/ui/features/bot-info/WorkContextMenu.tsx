import { View, type JSX } from "nsh";
import { Menu } from "nsh/desktop";
import type { Work } from "../../state/runtime";
import { buildWorkContextMenuItems } from "../../state/work-context-menu";

/** Context menu wrapper for work items in the header activity popover and Bot info panel. */
export function WorkContextMenu(props: {
  work: Work;
  onBeforeJump?: () => void;
  children: JSX.Element;
}) {
  return (
    <View
      onContextMenu={(e) => {
        const items = buildWorkContextMenuItems(props.work, {
          ...(props.onBeforeJump ? { onBeforeJump: props.onBeforeJump } : {}),
        });
        void Menu.popup(items, e.pagePosition);
      }}
    >
      {props.children}
    </View>
  );
}
