import {
  Animated,
  AnimatedValue,
  effect,
  LayoutAnimation,
  reduceMotion,
  View,
  type Easing,
  type JSX,
  type StyleProp,
  type ViewRef,
  type ViewStyle,
} from "nsh";
import type { Align, Placement } from "nsh/base";

/** Fast start, long settle curve for continuous open/close transitions. */
export const CONTINUOUS_EASE: Easing = [0.32, 0.72, 0, 1];
export const CONTINUOUS_CSS_EASE = "cubic-bezier(0.32, 0.72, 0, 1)" as const;
/** Moves within a single screen (reorders, flips, disclosure chevrons). */
export const MOVE_EASE: Easing = "easeInOut";

export const MOTION_MS = {
  desktop: {
    panel: 260,
    dialog: 280,
    popover: 220,
    popoverKey: 160,
    tab: 220,
    layout: 240,
    zoom: 200,
    stagger: 25,
    reduced: 150,
  },
  mobile: {
    screen: 460,
    sheet: 440,
    popover: 340,
    menu: 320,
    tab: 380,
    stagger: 25,
    reduced: 150,
  },
} as const;

export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export async function measureRect(ref: ViewRef | null | undefined): Promise<ScreenRect | null> {
  if (!ref) return null;
  try {
    const measured = await ref.measure();
    if (!measured) return null;
    const { width, height } = measured.bounds.size;
    if (width <= 0 || height <= 0) return null;
    return { x: measured.pagePosition.x, y: measured.pagePosition.y, width, height };
  } catch {
    return null;
  }
}

export interface FlipDelta {
  dx: number;
  dy: number;
  sx: number;
  sy: number;
  uniformScale: number;
}

/** Center-anchored FLIP delta from `from` to `to` so transform(progress=0) matches `from` and (progress=1) matches `to`. */
export function computeFlip(from: ScreenRect, to: ScreenRect): FlipDelta {
  const fromCx = from.x + from.width / 2;
  const fromCy = from.y + from.height / 2;
  const toCx = to.x + to.width / 2;
  const toCy = to.y + to.height / 2;
  const sx = Math.max(0.05, from.width / Math.max(1, to.width));
  const sy = Math.max(0.05, from.height / Math.max(1, to.height));
  return {
    dx: fromCx - toCx,
    dy: fromCy - toCy,
    sx,
    sy,
    uniformScale: Math.min(sx, sy),
  };
}

/** Corner/edge `transformOrigin` for a popover anchored on `placement` + `align`. */
export function popoverOrigin(placement: Placement, align: Align = "start"): string {
  if (placement === "bottom") {
    return align === "end" ? "top right" : align === "center" ? "top center" : "top left";
  }
  if (placement === "top") {
    return align === "end" ? "bottom right" : align === "center" ? "bottom center" : "bottom left";
  }
  if (placement === "left") {
    return align === "end" ? "bottom right" : align === "center" ? "right center" : "top right";
  }
  return align === "end" ? "bottom left" : align === "center" ? "left center" : "top left";
}

export function popoverAnchorStyle(placement: Placement, align: Align = "start", durationMs: number): ViewStyle {
  return {
    transformOrigin: popoverOrigin(placement, align),
    transitionProperty: "opacity, transform",
    transitionDuration: reduceMotion() ? MOTION_MS.desktop.reduced : durationMs,
    transitionTimingFunction: CONTINUOUS_CSS_EASE,
  };
}

export function popoverEdgeStyle(placement: Placement): ViewStyle {
  if (reduceMotion()) return { opacity: 0 };
  const offset = 6;
  const tx = placement === "left" ? offset : placement === "right" ? -offset : 0;
  const ty = placement === "top" ? offset : placement === "bottom" ? -offset : 0;
  return {
    opacity: 0,
    transform: `translate(${tx}px, ${ty}px) scale(0.92)`,
  };
}

/**
 * Triggers a native LayoutAnimation for the next commit in static containers (settings, sidebars, disclosure rows).
 * Never call from chat message streams so bottom-anchoring stays undisturbed.
 */
export function configureSectionLayout(duration: number = MOTION_MS.desktop.layout) {
  if (reduceMotion()) return;
  LayoutAnimation.configureNext({
    duration,
    create: { type: "easeInEaseOut", property: "opacity", duration: Math.round(duration * 0.85) },
    update: { type: "easeInEaseOut", duration },
    delete: { type: "easeInEaseOut", property: "opacity", duration: Math.round(duration * 0.7) },
  });
}

/**
 * Animates a view entering from the side of the selected tab/section (`direction`: +1 = from right/down, -1 = from left/up).
 * Interruptible: rapid switches start immediately from the current offset. Respects `reduceMotion()`.
 */
export function DirectionalPane(props: {
  keyValue: string;
  direction: number;
  axis?: "x" | "y";
  distance?: number;
  duration?: number;
  class?: string;
  style?: StyleProp<ViewStyle>;
  children?: JSX.Element;
}) {
  const opacity = new AnimatedValue(1);
  const shift = new AnimatedValue(0);
  let lastKey = props.keyValue;
  effect(() => {
    const nextKey = props.keyValue;
    if (nextKey === lastKey) return;
    lastKey = nextKey;
    const dir = props.direction || 1;
    const dist = props.distance ?? 18;
    const reduced = reduceMotion();
    const duration = reduced ? MOTION_MS.desktop.reduced : (props.duration ?? MOTION_MS.desktop.tab);
    opacity.set(0);
    shift.set(reduced ? 0 : dir * dist);
    const anim = Animated.parallel([
      Animated.timing(opacity, { toValue: 1, duration, easing: CONTINUOUS_EASE }),
      ...(reduced ? [] : [Animated.timing(shift, { toValue: 0, duration, easing: CONTINUOUS_EASE })]),
    ]);
    void anim.start();
    return () => { anim.stop(); };
  });
  const transform = props.axis === "y" ? [{ translateY: shift }] : [{ translateX: shift }];
  return (
    <View {...(props.class ? { class: props.class } : {})} style={[props.style, { opacity, transform }]}>
      {props.children}
    </View>
  );
}

/** Lightweight staggered fade-in for popover/menu rows once their container is mostly open. */
export function StaggerRow(props: {
  index: number;
  baseDelay?: number;
  stepMs?: number;
  maxItems?: number;
  duration?: number;
  class?: string;
  children?: JSX.Element;
}) {
  const reduced = reduceMotion();
  const capped = Math.min(props.index, props.maxItems ?? 8);
  const delay = reduced ? 0 : (props.baseDelay ?? 70) + capped * (props.stepMs ?? MOTION_MS.desktop.stagger);
  const opacity = new AnimatedValue(reduced ? 1 : 0);
  const translateY = new AnimatedValue(reduced ? 0 : 4);
  effect(() => {
    if (reduceMotion()) {
      opacity.set(1);
      translateY.set(0);
      return;
    }
    const duration = props.duration ?? 160;
    const anim = Animated.parallel([
      Animated.timing(opacity, { toValue: 1, duration, delay, easing: CONTINUOUS_EASE }),
      Animated.timing(translateY, { toValue: 0, duration, delay, easing: CONTINUOUS_EASE }),
    ]);
    void anim.start();
    return () => { anim.stop(); };
  });
  return (
    <View {...(props.class ? { class: props.class } : {})} style={{ opacity, transform: [{ translateY }] }}>
      {props.children}
    </View>
  );
}
