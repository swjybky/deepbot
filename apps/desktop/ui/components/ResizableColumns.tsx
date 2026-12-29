import { AnimatedValue, effect, reduceMotion, signal, View, type JSX } from "nsh";
import { CONTINUOUS_EASE, MOTION_MS } from "./motion";

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

/** Three columns with captured pointer drags. Constraints: design/layout.md */
export function ResizableColumns(props: {
  leading: JSX.Element;
  children: JSX.Element;
  trailing: JSX.Element;
  trailingVisible: boolean;
  defaultTrailingWidth?: number;
  minTrailingWidth?: number;
  resetTrailingWidth?: number | undefined;
  trailingFocused?: boolean;
  onTrailingResize?: ((width: number) => void) | undefined;
}) {
  const width = signal(1280);
  const leadingWidth = signal(280);
  const trailingWidth = signal(props.defaultTrailingWidth ?? 320);
  let lastDefaultTrailing = props.defaultTrailingWidth ?? 320;
  effect(() => {
    const next = props.defaultTrailingWidth ?? 320;
    if (next !== lastDefaultTrailing) {
      lastDefaultTrailing = next;
      trailingWidth.set(next);
    }
  });
  const minWidth = () => props.minTrailingWidth ?? 240;
  const scale = () => Math.min(1, width() / (180 + 320 + (props.trailingVisible ? minWidth() : 0)));
  const panelWidth = () => clamp(trailingWidth(), minWidth() * scale(), width() - 500 * scale());
  const trailing = () => props.trailingVisible ? panelWidth() : 0;
  // Only the panel translates. A global LayoutAnimation also animates every
  // rewrapped message's height/position and fights the chat's bottom anchoring.
  const hidden = new AnimatedValue(props.trailingVisible ? 0 : 1);
  const panelVisible = signal(props.trailingVisible);
  effect(() => {
    const target = props.trailingVisible ? 0 : 1;
    const open = props.trailingVisible;
    if (open) panelVisible.set(true);
    if (reduceMotion()) { hidden.set(target); panelVisible.set(open); }
    else void hidden.timing(target, { duration: MOTION_MS.desktop.panel, easing: CONTINUOUS_EASE }).then(({ finished }) => {
      if (finished) panelVisible.set(open);
    });
    return () => { void hidden.stop(); };
  });
  const leading = () => clamp(leadingWidth(), 180 * scale(), width() - 320 * scale() - trailing());
  const inFocus = () => !!props.trailingFocused && props.trailingVisible;
  const behind = () => inFocus() ? "hidden" as const : "visible" as const;
  const resize = (value: number) => trailingWidth.set(clamp(value, minWidth() * scale(), width() - 320 * scale() - leading()));
  return <View class="min-w-0 flex-1 flex-row overflow-hidden" onLayout={({ bounds }) => width.set(bounds.size.width)}>
    <View class="shrink-0 overflow-hidden" style={{ width: leading(), visibility: behind() }} testID="sidebar-column">{props.leading}</View>
    <View class="min-w-0 flex-1 overflow-hidden" style={{ visibility: behind() }} testID="chat-column">{props.children}</View>
    <View class="shrink-0" style={{ width: trailing() }} testID="info-column" />
    <View class="absolute bottom-0 right-0 top-0 overflow-hidden"
      style={{ width: inFocus() ? width() : panelWidth(), visibility: panelVisible() ? "visible" : "hidden", pointerEvents: props.trailingVisible ? "auto" : "none", transform: [{ translateX: hidden.mul(panelWidth()) }] }} testID="info-panel-content">{props.trailing}</View>
    {!inFocus() ? <ColumnDivider
      index={0} position={leading()} value={leading()} min={180 * scale()} max={width() - 320 * scale() - trailing()}
      onChange={(value) => leadingWidth.set(clamp(value, 180 * scale(), width() - 320 * scale() - trailing()))}
    /> : null}
    {props.trailingVisible && !inFocus() ? <ColumnDivider
      index={1} position={width() - trailing()} value={trailing()} min={minWidth() * scale()} max={width() - 320 * scale() - leading()}
      reverse onChange={resize}
      onCommit={() => props.onTrailingResize?.(trailingWidth())}
      resetWidth={props.resetTrailingWidth}
    /> : null}
  </View>;
}

function ColumnDivider(props: { index: number; position: number; value: number; min: number; max: number; reverse?: boolean; onChange: (value: number) => void; onCommit?: () => void; resetWidth?: number | undefined }) {
  const dragging = signal(false);
  let lastTap = -Infinity;
  let startX = 0;
  let startWidth = 0;
  const move = (pageX: number) => props.onChange(startWidth + (pageX - startX) * (props.reverse ? -1 : 1));
  return <View
    class="absolute bottom-0 top-0 z-10 w-[9px] items-center group"
    style={{ left: props.position - 4, cursor: "col-resize" }}
    role="adjustable" accessibilityLabel={props.index === 0 ? "调整左侧栏宽度" : "调整右侧栏宽度"}
    accessibilityValue={{ min: props.min, max: props.max, now: props.value }}
    accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
    onAccessibilityAction={({ actionName }) => {
      props.onChange(props.value + (actionName === "increment" ? 16 : -16));
      props.onCommit?.();
    }}
    onStartShouldSetResponder={() => true}
    onResponderGrant={(event) => { startX = event.pageX; startWidth = props.value; dragging.set(true); return true; }}
    onResponderMove={(event) => move(event.pageX)}
    onResponderRelease={(event) => {
      const tap = Math.abs(event.pageX - startX) < 3;
      if (tap && props.resetWidth !== undefined && event.timestamp - lastTap < 400) {
        props.onChange(props.resetWidth);
        lastTap = -Infinity;
      } else {
        move(event.pageX);
        lastTap = tap ? event.timestamp : -Infinity;
      }
      props.onCommit?.();
      dragging.set(false);
    }}
    onResponderTerminate={() => dragging.set(false)}
    onResponderTerminationRequest={() => false}
    testID={`column-divider-${props.index}`}
  >
    <View class={`h-full w-px ${dragging() ? "bg-ring" : "bg-border group-hover:bg-ring"}`} />
  </View>;
}
