import { Animated, AnimatedValue, effect, reduceMotion, Text, token, View, type JSX } from "nsh";
import { Pressable } from "./Pressable";
import type { IconName } from "../theme/icons";
import { Icon } from "./Icon";
import { CONTINUOUS_EASE, MOTION_MS } from "./motion";

const NAV_ITEM_HEIGHT = 38;
const NAV_ITEM_GAP = 2;
const NAV_ITEM_STRIDE = NAV_ITEM_HEIGHT + NAV_ITEM_GAP;

/** A vertical list of navigation items (设置分类) with a continuous sliding active pill. */
export function NavList(props: { activeIndex?: number; children?: JSX.Element }) {
  const hasIndicator = () => props.activeIndex !== undefined && props.activeIndex >= 0;
  const y = new AnimatedValue(Math.max(0, props.activeIndex ?? 0) * NAV_ITEM_STRIDE);
  const stretch = new AnimatedValue(1);
  let lastIndex = props.activeIndex ?? -1;
  effect(() => {
    const idx = props.activeIndex ?? -1;
    if (idx < 0) return;
    const targetY = idx * NAV_ITEM_STRIDE;
    if (lastIndex < 0 || reduceMotion()) {
      lastIndex = idx;
      y.set(targetY);
      stretch.set(1);
      return;
    }
    if (idx === lastIndex) return;
    lastIndex = idx;
    const dur = MOTION_MS.desktop.tab;
    const anim = Animated.parallel([
      Animated.timing(y, { toValue: targetY, duration: dur, easing: CONTINUOUS_EASE }),
      Animated.keyframes(stretch, {
        duration: dur,
        keyframes: [
          { offset: 0, value: 1 },
          { offset: 0.35, value: 1.14, easing: "easeOut" },
          { offset: 1, value: 1, easing: CONTINUOUS_EASE },
        ],
      }),
    ]);
    void anim.start();
    return () => { anim.stop(); };
  });
  return (
    <View class="relative gap-0.5">
      <If when={hasIndicator()}>
        <View
          class="pointer-events-none absolute left-0 right-0 top-0 h-[38px] rounded-field bg-nav-active"
          style={{ transform: [{ translateY: y }, { scaleY: stretch }] }}
        />
      </If>
      {props.children}
    </View>
  );
}

export interface NavItemProps {
  label: string;
  icon: IconName;
  selected: boolean;
  onPress: () => void;
  testID?: string;
  /** True when the parent NavList renders the traveling active pill behind items. */
  slidingIndicator?: boolean;
}

/** One item of a NavList: 38pt, icon + label, filled while selected. */
export function NavItem(props: NavItemProps) {
  return (
    <Pressable
      selected={props.selected}
      onPress={props.onPress}
      testID={props.testID}
      class={`h-[38px] flex-row items-center gap-2.5 rounded-field px-3 hover:bg-chip/70 ${props.slidingIndicator ? "" : "selected:bg-nav-active"}`}
    >
      <Icon name={props.icon} size={17} strokeWidth={1.7} color={token("icon-foreground")} />
      <Text class={`text-body text-foreground ${props.selected ? "font-medium" : ""}`}>{props.label}</Text>
    </Pressable>
  );
}
