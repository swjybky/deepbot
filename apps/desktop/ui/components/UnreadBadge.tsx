import { Text, token, View } from "nsh";

/** Visual representation of a WeChat-style avatar corner unread badge. */
export type UnreadBadgeDisplay =
  | { kind: "none" }
  | { kind: "dot" }
  | { kind: "count"; label: string; pill: boolean };

/** Preset sizing matched to avatar diameter: `sm` (42px), `md` (56–64px), `lg` (88px). */
export type UnreadBadgeSize = "sm" | "md" | "lg";

/** Classic WeChat unread badge red. */
export const UNREAD_BADGE_BG = "#FA5151";

export function resolveUnreadBadge(count: number, muted = false): UnreadBadgeDisplay {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (safe <= 0) return { kind: "none" };
  if (muted) return { kind: "dot" };
  if (safe > 99) return { kind: "count", label: "99+", pill: true };
  return { kind: "count", label: String(safe), pill: safe >= 10 };
}

export function unreadBadgeAccessibilityLabel(display: UnreadBadgeDisplay): string | undefined {
  if (display.kind === "none") return undefined;
  if (display.kind === "dot") return "未读（免打扰）";
  return display.label === "99+" ? "超过 99 条未读" : `${display.label} 条未读`;
}

interface SizeMetrics {
  height: number;
  borderWidth: number;
  dotSize: number;
  pillPaddingX: number;
  pillMinWidth: number;
  textClass: string;
  dotOffset: { top: number; right: number };
  circleOffset: { top: number; right: number };
  pillOffset: { top: number; right: number };
}

const SIZE_METRICS: Record<UnreadBadgeSize, SizeMetrics> = {
  sm: {
    height: 18,
    borderWidth: 1.5,
    dotSize: 11,
    pillPaddingX: 5,
    pillMinWidth: 22,
    textClass: "text-[10px]",
    dotOffset: { top: -2, right: -2 },
    circleOffset: { top: -5, right: -5 },
    pillOffset: { top: -5, right: -6 },
  },
  md: {
    height: 20,
    borderWidth: 1.5,
    dotSize: 12,
    pillPaddingX: 5.5,
    pillMinWidth: 24,
    textClass: "text-[11px]",
    dotOffset: { top: -2, right: -2 },
    circleOffset: { top: -4, right: -4 },
    pillOffset: { top: -4, right: -6 },
  },
  lg: {
    height: 22,
    borderWidth: 2,
    dotSize: 13,
    pillPaddingX: 6,
    pillMinWidth: 26,
    textClass: "text-[12px]",
    dotOffset: { top: -1, right: -1 },
    circleOffset: { top: -3, right: -3 },
    pillOffset: { top: -3, right: -5 },
  },
};

export interface UnreadBadgeProps {
  /** Unread message count for this Bot (<= 0 hides the badge). */
  count: number;
  /** When true and `count > 0`, renders a compact unnumbered red dot instead of digits. */
  muted?: boolean;
  /** Scales the badge to the surrounding avatar (`sm` 42px, `md` 56–64px, `lg` 88px). */
  size?: UnreadBadgeSize;
  /** Outer ring color separating the red badge from red/photo avatars and the surface behind it. */
  ringColor?: string;
  testID?: string;
}

/**
 * WeChat-style floating unread badge anchored to the top-right outer rim of an avatar wrapper.
 * Renders a perfect circle for 1–9, a rounded capsule for 10–99 / 99+, and a small red dot when muted.
 */
export function UnreadBadge(props: UnreadBadgeProps) {
  const display = () => resolveUnreadBadge(props.count, Boolean(props.muted));
  const metrics = () => SIZE_METRICS[props.size ?? "sm"];
  const ring = () => props.ringColor ?? token("card");
  const countStyle = () => {
    const d = display();
    const m = metrics();
    const isPill = d.kind === "count" && d.pill;
    const offset = isPill ? m.pillOffset : m.circleOffset;
    return {
      top: offset.top,
      right: offset.right,
      height: m.height,
      ...(isPill
        ? { minWidth: m.pillMinWidth, paddingHorizontal: m.pillPaddingX }
        : { width: m.height }),
      borderRadius: m.height / 2,
      backgroundColor: UNREAD_BADGE_BG,
      borderWidth: m.borderWidth,
      borderColor: ring(),
      pointerEvents: "none" as const,
    };
  };
  const countLabel = () => {
    const d = display();
    return d.kind === "count" ? d.label : "";
  };
  return (
    <>
      <If when={display().kind === "dot"}>
        <View
          testID={props.testID}
          accessible
          role="text"
          accessibilityLabel="未读（免打扰）"
          class="absolute rounded-full"
          style={{
            top: metrics().dotOffset.top,
            right: metrics().dotOffset.right,
            width: metrics().dotSize,
            height: metrics().dotSize,
            borderRadius: metrics().dotSize / 2,
            backgroundColor: UNREAD_BADGE_BG,
            borderWidth: metrics().borderWidth,
            borderColor: ring(),
            pointerEvents: "none",
          }}
        />
      </If>
      <If when={display().kind === "count"}>
        <View
          testID={props.testID}
          accessible
          role="text"
          accessibilityLabel={unreadBadgeAccessibilityLabel(display()) ?? "未读"}
          class="absolute items-center justify-center rounded-full"
          style={countStyle()}
        >
          <Text
            class={`text-center font-bold leading-none text-white ${metrics().textClass}`}
            style={{ fontVariant: "tabular-nums" }}
          >
            {countLabel()}
          </Text>
        </View>
      </If>
    </>
  );
}
