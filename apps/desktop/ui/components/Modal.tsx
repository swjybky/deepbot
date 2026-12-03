import { Animated, AnimatedValue, computed, effect, reduceMotion, signal, Text, token, untracked, View, windowSize, type JSX, type ViewRef } from "nsh";
import { Dialog } from "nsh/base";
import { FeedbackHost } from "./FeedbackHost";
import { IconButton } from "./IconButton";
import { computeFlip, CONTINUOUS_EASE, MOTION_MS, type ScreenRect } from "./motion";

export interface ModalProps {
  open: boolean;
  /** Escape, a backdrop press and every close button call it; the owner sets `open` to false. */
  onClose: () => void;
  /** Points. 440 for a form dialog, 920 for the settings window. */
  width: number;
  /** Points; leave out to fit the content. */
  height?: number;
  /** A row of content (e.g. a sidebar beside a pane) instead of the default column. */
  row?: boolean;
  animation?: "fade" | "none";
  /** Optional trigger card/thumbnail rect for continuous grow-from-source opening. */
  sourceRect?: ScreenRect | null;
  feedbackWithinCard?: boolean;
  testID?: string;
  children?: JSX.Element;
}

/**
 * The one modal surface of the app: a dimmed backdrop and a white card in the middle of the window.
 * Compose it with ModalHeader / ModalBody / ModalFooter, or lay out its content freely and add
 * a ModalCloseButton. Constraints: design/components/dialog.md
 */
export function Modal(props: ModalProps) {
  // A refresh of the data behind an open modal must keep the same native dialog mounted.
  const open = computed(() => props.open);
  // Keep the form's mounted subtree when the sibling feedback layer changes.
  const content = untracked(() => props.children);
  const feedbackAnchor = signal<ViewRef | null>(null);
  const tx = new AnimatedValue(0);
  const ty = new AnimatedValue(0);
  const scale = new AnimatedValue(1);
  const innerOpacity = new AnimatedValue(1);

  effect(() => {
    const isOpen = open();
    if (!isOpen) return;
    if (reduceMotion()) {
      tx.set(0);
      ty.set(0);
      scale.set(1);
      innerOpacity.set(1);
      return;
    }
    const source = untracked(() => props.sourceRect);
    const win = untracked(windowSize);
    const targetW = props.width;
    const targetH = props.height ?? Math.min(560, win.height - 64);
    if (source && source.width > 0 && source.height > 0) {
      const target: ScreenRect = {
        x: (win.width - targetW) / 2,
        y: (win.height - targetH) / 2,
        width: targetW,
        height: targetH,
      };
      const flip = computeFlip(source, target);
      const startScale = Math.max(0.55, Math.min(0.92, flip.uniformScale));
      tx.set(flip.dx);
      ty.set(flip.dy);
      scale.set(startScale);
      innerOpacity.set(0.35);
    } else {
      tx.set(0);
      ty.set(10);
      scale.set(0.96);
      innerOpacity.set(1);
    }
    const duration = MOTION_MS.desktop.dialog;
    const anim = Animated.parallel([
      Animated.timing(tx, { toValue: 0, duration, easing: CONTINUOUS_EASE }),
      Animated.timing(ty, { toValue: 0, duration, easing: CONTINUOUS_EASE }),
      Animated.timing(scale, { toValue: 1, duration, easing: CONTINUOUS_EASE }),
      Animated.timing(innerOpacity, { toValue: 1, duration: Math.round(duration * 0.6), delay: Math.round(duration * 0.25), easing: CONTINUOUS_EASE }),
    ]);
    void anim.start();
    return () => { anim.stop(); };
  });

  return (
    <Dialog
      open={open()}
      animation={props.animation ?? "fade"}
      onOpenChange={({ open }) => !open && props.onClose()}
      backdropStyle={{ backgroundColor: token("overlay") }}
      testID={props.testID}
      class={`m-auto overflow-hidden rounded-dialog bg-card shadow-dialog ${props.row ? "flex-row" : ""}`}
      style={{
        width: props.width,
        ...(props.height === undefined ? {} : { height: props.height }),
        transform: [{ translateX: tx }, { translateY: ty }, { scale }],
      }}
    >
      <View class={`${props.height === undefined ? "min-w-0" : "min-h-0 min-w-0 flex-1"} ${props.row ? "flex-row" : ""}`} style={{ opacity: innerOpacity }}>
        {content}
      </View>
      <If when={!!props.feedbackWithinCard}><View class="pointer-events-none absolute left-4 right-4 top-16 h-px" ref={view => feedbackAnchor.set(view)} /></If>
      <FeedbackHost anchor={feedbackAnchor()} width={props.width - 32} />
    </Dialog>
  );
}

/** Title row: 16pt semibold title and a close button, divided from the body. */
export function ModalHeader(props: ({ title: string; tabs?: never } | { tabs: JSX.Element; title?: never }) & { onClose: () => void; actions?: JSX.Element }) {
  return (
    <View class={`flex-row items-center justify-between border-b border-divider pr-4 ${props.tabs ? "py-2.5 pl-3.5" : "py-4 pl-5"}`}>
      {props.tabs ?? <Text role="header" class="min-w-0 flex-1 line-clamp-1 text-title font-semibold text-foreground">
        {props.title}
      </Text>}
      <View class="flex-row items-center gap-2">
        {props.actions}
        <IconButton icon="close" variant="ghost" label="关闭" onPress={props.onClose} />
      </View>
    </View>
  );
}

export function ModalBody(props: { children?: JSX.Element }) {
  return <View class="gap-5 px-6 pb-6 pt-[22px]">{props.children}</View>;
}

/** Actions at the end: secondary (取消) first, the primary action last. */
export function ModalFooter(props: { children?: JSX.Element; leading?: JSX.Element }) {
  if (props.leading) return (
    <View class="flex-row items-center justify-between gap-2 border-t border-divider px-4 py-3.5">
      {props.leading}
      <View class="flex-row items-center gap-2">{props.children}</View>
    </View>
  );
  return <View class="flex-row justify-end gap-2 border-t border-divider px-4 py-3.5">{props.children}</View>;
}

/** The close button of a modal without a header: top right corner. */
export function ModalCloseButton(props: { onClose: () => void; label?: string }) {
  return (
    <View class="absolute right-3.5 top-3.5">
      <IconButton icon="close" variant="ghost" label={props.label ?? "关闭"} onPress={props.onClose} />
    </View>
  );
}
