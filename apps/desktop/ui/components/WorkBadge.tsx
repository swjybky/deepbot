import { cleanup, colorScheme, createMotion, effect, reduceMotion, Text, token, View } from "nsh";

/** Semantic tone for the top-left running-work badge. */
export type WorkBadgeTone = "running" | "attention";

/** Visual representation of a Bot avatar's top-left active-work badge. */
export type WorkBadgeDisplay =
  | { kind: "none" }
  | {
      kind: "count";
      count: number;
      /** `"1"`..`"9"` or `"9+"` when `count > 9`. */
      label: string;
      cap: boolean;
      tone: WorkBadgeTone;
    };

/** Preset sizing matched to avatar diameter: `sm` (42px), `md` (56–64px), `lg` (88px). */
export type WorkBadgeSize = "sm" | "md" | "lg";

/** Semantic palette aligned with the design spec for both light and dark themes. */
export const WORK_BADGE_COLORS = {
  light: {
    running: "#158C47",
    runningMuted: "#5D9C79",
    attention: "#D06B08",
  },
  dark: {
    running: "#1FA85B",
    runningMuted: "#488262",
    attention: "#E08214",
  },
} as const;

export function resolveWorkBadge(count: number, tone: WorkBadgeTone = "running"): WorkBadgeDisplay {
  const safe = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
  if (safe <= 0) return { kind: "none" };
  const cap = safe > 9;
  return {
    kind: "count",
    count: safe,
    label: cap ? "9+" : String(safe),
    cap,
    tone,
  };
}

/** Attention orange stays full-strength even on muted rows so blocked approvals are never masked. */
export function resolveWorkBadgeColor(
  tone: WorkBadgeTone,
  muted = false,
  scheme: "light" | "dark" = "light",
): string {
  const palette = WORK_BADGE_COLORS[scheme];
  if (tone === "attention") return palette.attention;
  return muted ? palette.runningMuted : palette.running;
}

export function workBadgeAccessibilityLabel(display: WorkBadgeDisplay): string | undefined {
  if (display.kind === "none") return undefined;
  const countText = display.cap ? "超过 9 件进行中事项" : `${display.label} 件进行中事项`;
  return display.tone === "attention" ? `${countText}（有待审批或受阻）` : countText;
}

interface SizeMetrics {
  height: number;
  borderRadius: number;
  borderWidth: number;
  capMinWidth: number;
  capPaddingX: number;
  singleTextClass: string;
  capTextClass: string;
  singleOffset: { top: number; left: number };
  capOffset: { top: number; left: number };
}

// One step lighter than UnreadBadge (2px smaller) with squircle corners so color-blind users can
// distinguish left work badges from right circular unread badges by silhouette alone.
const SIZE_METRICS: Record<WorkBadgeSize, SizeMetrics> = {
  sm: {
    height: 16,
    borderRadius: 5.5,
    borderWidth: 1.5,
    capMinWidth: 21,
    capPaddingX: 3.5,
    singleTextClass: "text-[9.5px]",
    capTextClass: "text-[9px]",
    singleOffset: { top: -4, left: -5 },
    capOffset: { top: -4, left: -6 },
  },
  md: {
    height: 18,
    borderRadius: 6,
    borderWidth: 2,
    capMinWidth: 23,
    capPaddingX: 4.5,
    singleTextClass: "text-[10.5px]",
    capTextClass: "text-[10px]",
    singleOffset: { top: -2, left: -2 },
    capOffset: { top: -2, left: -4 },
  },
  lg: {
    height: 20,
    borderRadius: 7,
    borderWidth: 2,
    capMinWidth: 26,
    capPaddingX: 5,
    singleTextClass: "text-[11px]",
    capTextClass: "text-[10.5px]",
    singleOffset: { top: 0, left: 0 },
    capOffset: { top: 0, left: -2 },
  },
};

export interface WorkBadgeProps {
  /** Pre-resolved display model (preferred when caller derives both count and attention tone). */
  display?: WorkBadgeDisplay;
  /** Fallback running count when `display` is not supplied (e.g. mobile / peer summary). */
  count?: number;
  /** Fallback tone when `display` is not supplied (defaults to `"running"`). */
  tone?: WorkBadgeTone;
  /** Softens green running tone on muted Bots without hiding digits; attention tone stays unchanged. */
  muted?: boolean;
  /** Scales the badge to the surrounding avatar (`sm` 42px, `md` 56–64px, `lg` 88px). */
  size?: WorkBadgeSize;
  /** Outer cutout ring color matching the surface behind the avatar. */
  ringColor?: string;
  testID?: string;
}

/**
 * Floating squircle active-work counter anchored to the top-left outer rim of an avatar wrapper.
 * Static at rest (0 fps); plays a single 180ms pop when the count changes (respecting reduceMotion).
 */
export function WorkBadge(props: WorkBadgeProps) {
  const display = (): WorkBadgeDisplay =>
    props.display ?? resolveWorkBadge(props.count ?? 0, props.tone ?? "running");
  const metrics = () => SIZE_METRICS[props.size ?? "sm"];
  const ring = () => props.ringColor ?? token("sidebar");

  const pop = createMotion({ initial: { scale: 1 } });
  let prevCount: number | undefined;
  effect(() => {
    const d = display();
    const nextCount = d.kind === "count" ? d.count : 0;
    const prev = prevCount;
    prevCount = nextCount;
    if (prev === undefined || prev === nextCount || nextCount <= 0 || reduceMotion()) return;
    void pop.play({
      keyframes: [
        { offset: 0, scale: 0.76 },
        { offset: 0.55, scale: 1.12 },
        { offset: 1, scale: 1 },
      ],
      duration: 180,
      iterations: 1,
    });
  });
  cleanup(() => { void pop.stop(); });

  const badgeStyle = () => {
    const d = display();
    const m = metrics();
    const isCap = d.kind === "count" && d.cap;
    const offset = isCap ? m.capOffset : m.singleOffset;
    const tone: WorkBadgeTone = d.kind === "count" ? d.tone : "running";
    return {
      ...pop.style,
      top: offset.top,
      left: offset.left,
      height: m.height,
      ...(isCap
        ? { minWidth: m.capMinWidth, paddingHorizontal: m.capPaddingX }
        : { width: m.height }),
      borderRadius: m.borderRadius,
      backgroundColor: resolveWorkBadgeColor(tone, Boolean(props.muted), colorScheme()),
      borderWidth: m.borderWidth,
      borderColor: ring(),
      pointerEvents: "none" as const,
    };
  };

  const textClass = () => {
    const d = display();
    const m = metrics();
    const sizeClass = d.kind === "count" && d.cap ? m.capTextClass : m.singleTextClass;
    return `text-center font-bold leading-none text-white ${sizeClass}`;
  };

  const countLabel = () => {
    const d = display();
    return d.kind === "count" ? d.label : "";
  };

  return (
    <If when={display().kind === "count"}>
      <View
        testID={props.testID}
        accessible
        role="text"
        accessibilityLabel={workBadgeAccessibilityLabel(display()) ?? "进行中事项"}
        class="absolute items-center justify-center"
        style={badgeStyle()}
      >
        <Text class={textClass()} style={{ fontVariant: "tabular-nums" }}>
          {countLabel()}
        </Text>
      </View>
    </If>
  );
}
