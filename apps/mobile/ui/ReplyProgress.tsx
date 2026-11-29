import { computed, View } from "nsh";
import { PulsingDots } from "../../desktop/ui/components/PulsingDots";
import { progressAccessibilityLabel, type ReplyProgress as Progress } from "./reply-progress";

/**
 * The owner's reply in progress at the end of the message list: mirrors the desktop's staggered
 * Bot-colored pulsing dots without visible process text while keeping accessibility semantics.
 */
export function ReplyProgress(p: { progress: Progress; color: string }) {
  const label = computed(() => progressAccessibilityLabel(p.progress));
  return <View testID="mobile-reply-progress" class="self-start py-2" accessibilityLabel={label()} accessibilityState={{ busy: true }}>
    <View class="h-6 justify-center"><PulsingDots color={p.color} testID="mobile-thinking-dot"/></View>
  </View>;
}
