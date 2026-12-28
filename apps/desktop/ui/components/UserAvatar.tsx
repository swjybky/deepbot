import { Canvas, View } from "nsh";
import { resolveUserBloub } from "../../../../packages/agent/src/bloub-avatar";
import { drawBloubFrame2D, sampleStaticBloubFrame } from "../avatar/bloub-renderer";

/**
 * Deterministic Bloub avatar for a user account or chat participant.
 * Always renders at 0 fps (static poster) with an accessible label.
 */
export function UserAvatar(props: { name: string; seed?: string | undefined; size?: number | undefined }) {
  const size = () => props.size ?? 34;
  const resolved = () => resolveUserBloub(props.seed?.trim() || props.name);
  const label = () => (props.name.trim() ? `${props.name.trim()} 的头像` : "用户头像");

  return (
    <View
      testID="user-avatar-bloub"
      accessible
      role="image"
      accessibilityLabel={label()}
      class="shrink-0 items-center justify-center"
      style={{ width: size(), height: size() }}
    >
      <Canvas
        style={{ width: size(), height: size() }}
        draw={(cx, canvasSize) => {
          const r = resolved();
          const drawSize = Math.min(canvasSize.width, canvasSize.height);
          const frame = sampleStaticBloubFrame({
            shape: r.shape,
            expression: r.expression,
            view: r.view,
            state: "idle",
            posterTime: 0,
            size: drawSize,
          });
          drawBloubFrame2D(cx, frame, {
            size: drawSize,
            colorHex: r.color,
            material: r.material,
          });
        }}
      />
    </View>
  );
}
