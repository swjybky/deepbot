import { Overlay, Text, View, type Bounds } from "nsh";
import { Pressable } from "../../../components";
import { lineBadge, type LineSpan } from "./herdr-file-ref";

export type CodeSelection = { bounds: Bounds; span: LineSpan };
export function HerdrSelectionPopover(props: {
  selection: CodeSelection;
  close: () => void;
  quote: () => void;
  reference: () => void;
  copy: () => void;
}) {
  const actions = [
    { id: "quote", label: "引用选中内容", run: props.quote },
    { id: "reference", label: "加入参考", run: props.reference },
    { id: "copy", label: "复制", run: props.copy },
  ];
  return (
    <Overlay anchor={props.selection.bounds} placement="bottom" offset={6} margin={8}
      onCancel={props.close} onPressOutside={props.close}>
      <View testID="herdr-selection" class="flex-row items-center gap-0.5 rounded-xl border border-edge bg-card p-1 shadow-float">
        <Each of={actions} key={a => a.id}>
          {action => (
            <Pressable onPress={() => action().run()} testID={"herdr-selection-" + action().id}
              class="h-7 justify-center rounded-control px-2 hover:bg-secondary active:bg-chip">
              <Text class="text-caption font-medium text-foreground">{action().label}</Text>
            </Pressable>
          )}
        </Each>
        <View class="mx-1 rounded-control bg-secondary px-1.5 py-1">
          <Text testID="herdr-selection-lines" class="font-mono text-[11px] text-muted-foreground">
            {lineBadge(props.selection.span.startLine, props.selection.span.endLine)}
          </Text>
        </View>
      </View>
    </Overlay>
  );
}
