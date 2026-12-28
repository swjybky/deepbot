import { Canvas, cleanup, effect, Image, reduceMotion, signal, untracked, View, type Accessor, type MouseEvent, type Point, type ViewRef } from "nsh";
import type { BloubExpressionId, BloubMaterialId, BloubViewId } from "../../../../packages/agent/src/protocol";
import { fnv1a32, resolveBotBloub } from "../../../../packages/agent/src/bloub-avatar";
import { createEngine, type ActionId, type AvatarEngine, type Frame, type StateId } from "../avatar/bloub-core";
import { resolveBloubMoodDirective, statePosterSeconds, type AvatarMood, type BloubMoodDirective } from "../avatar/bloub-mood";
import { precomputedBloubShape } from "../avatar/bloub-profiles";
import { bloubFaceFor, drawBloubFrame2D, sampleStaticBloubFrame } from "../avatar/bloub-renderer";
import type { AvatarShapeId, AvatarStyleId } from "../theme/avatar";

export type { AvatarMood, BloubMoodDirective };
export { resolveBloubMoodDirective };

/** Neutral friendly centered gaze (hover glides gently toward the pointer). */
export const REST_LOOK: Point = { x: 0, y: 0 };

/** Deterministic phase offset in [0, 2π) so sibling active avatars never animate in lockstep. */
export function seedPhase(seed?: string): number {
  if (!seed) return 0;
  return (fnv1a32(seed) % 6283) / 1000;
}

/** The area an avatar follows the mouse in: the row, tile or button behind it. */
export interface AvatarHover {
  /** The mouse in the root view while it is over the area, else null. */
  mouse: Accessor<Point | null>;
  /** Spread on the area's view. */
  handlers: { onMouseMove: (e: MouseEvent) => void; onMouseLeave: () => void };
}

export function avatarHover(): AvatarHover {
  const mouse = signal<Point | null>(null);
  return {
    mouse: () => mouse(),
    handlers: { onMouseMove: (e) => mouse.set(e.pagePosition), onMouseLeave: () => mouse.set(null) },
  };
}

/**
 * Normalized look vector in [-1, 1] toward `mouse` (in the avatar's coordinates; null while
 * outside the area) for an avatar of `size`.
 */
export function eyeLook(mouse: Point | null, size: number): Point {
  if (!mouse) return REST_LOOK;
  const dx = mouse.x - size / 2;
  const dy = mouse.y - size / 2;
  const d = Math.hypot(dx, dy);
  if (d === 0) return { x: 0, y: 0 };
  const t = Math.min(1, d / (size / 2));
  return { x: (dx / d) * t, y: (dy / d) * t };
}

/** Converts normalized 2D pointer look into Bloub head gaze angles (degrees). */
function pointerToBloubLook(mouse: Point | null, size: number) {
  if (!mouse) {
    return { yaw: 0, pitch: 0, spin: 0, mix: 0, wander: 1, blink: 0 };
  }
  const look = eyeLook(mouse, size);
  return {
    yaw: look.x * 28,
    pitch: -look.y * 22,
    spin: look.x * -4,
    mix: 1,
    wander: 0,
    blink: 0,
  };
}

const GESTURE_WINDOW_MS = 1150;
const TRANSITION_WINDOW_MS = 320;

export interface BotAvatarActionTrigger {
  readonly id: ActionId;
  readonly seq: number;
}

export interface BotAvatarProps {
  shape: AvatarShapeId | string;
  color: string;
  /** Legacy built-in 2D style ID (auto-mapped when explicit expression/material are omitted). */
  style?: AvatarStyleId | string | undefined;
  /** Explicit Bloub resting expression override. */
  expression?: BloubExpressionId | undefined;
  /** Explicit Bloub material override (`flat` | `sticker` | `matrix`). */
  material?: BloubMaterialId | undefined;
  /** Explicit Bloub camera view preset (`auto` | `center` | `up` | `side`). */
  view?: BloubViewId | undefined;
  /** Optional custom local avatar image data URI; preserved as fallback override over Bloub. */
  image?: string | undefined;
  /** Points: 18 participant, 30 header pill, 42 list row, 64 pinned tile, 84 info panel, 96-120 dialog. */
  size: number;
  /** Live sidebar/chat state driving Bloub's expressions, continuous states, and one-shot gestures. */
  mood?: AvatarMood | undefined;
  /** Optional continuous Bloub state override for interactive editor previews. */
  previewState?: StateId | undefined;
  /** Optional one-shot Bloub gesture trigger (increment `seq` to replay). */
  playAction?: BotAvatarActionTrigger | undefined;
  /** Render as a lightweight 0-fps static poster (for picker thumbnails; skips engine/rAF/hover loops). */
  static?: boolean | undefined;
  /** Stable identifier (e.g. bot id) for deterministic fallback and staggered animation phase. */
  seed?: string | undefined;
  /** The background behind the avatar whose mouse the icon follows; the avatar itself if left out. */
  hover?: AvatarHover | undefined;
}

function resolveEffectiveDirective(
  mood: AvatarMood,
  baseExpression: BloubExpressionId,
  hovered: boolean,
  previewState?: StateId,
): BloubMoodDirective {
  const directive = resolveBloubMoodDirective(mood, baseExpression, hovered);
  if (!previewState) return directive;
  return {
    ...directive,
    state: previewState,
    expression: baseExpression,
    continuous: previewState !== "idle" && previewState !== "sleep",
    interactive: previewState !== "sleep",
    offline: false,
    posterTime: statePosterSeconds(previewState),
  };
}

interface RenderedBloub {
  readonly frame: Frame;
  readonly nowSec: number;
}

/**
 * A Bot's avatar: either a crisp circular custom local image (`avatarImage`), or a live Bloub
 * character rendered via `@meowsora/bloub-core` headless engine onto NSH 2D `<Canvas>`.
 *
 * Strictly enforces 0 fps when offline, resting, muted, settled awake/attention, or `reduceMotion()`.
 */
export function BotAvatar(props: BotAvatarProps) {
  if (props.static) {
    return (
      <View class="relative shrink-0" style={{ width: props.size, height: props.size }}>
        <Canvas
          testID="bot-avatar-bloub"
          style={{ width: props.size, height: props.size }}
          draw={(cx, size) => {
            const r = resolveBotBloub({
              id: props.seed,
              shape: props.shape,
              color: props.color,
              avatarStyle: props.style,
              avatarExpression: props.expression,
              avatarMaterial: props.material,
              avatarView: props.view,
            });
            const d = resolveEffectiveDirective(props.mood ?? "awake", r.expression, false, props.previewState);
            const drawSize = Math.min(size.width, size.height);
            const frame = sampleStaticBloubFrame({
              shape: r.shape,
              expression: d.expression,
              view: r.view,
              state: d.state,
              posterTime: d.posterTime,
              size: drawSize,
            });
            drawBloubFrame2D(cx, frame, {
              size: drawSize,
              colorHex: r.color,
              material: r.material,
              offline: d.offline,
              nowSec: d.posterTime,
            });
          }}
        />
      </View>
    );
  }

  const own = avatarHover();
  const area = props.hover ?? own;
  let node: ViewRef | undefined;
  let inside = false;
  const origin = signal<Point | null>(null);

  effect(() => {
    const now = area.mouse() !== null;
    if (now && !inside && node) void node.measure().then((m) => origin.set(m?.pagePosition ?? null));
    inside = now;
  });

  const mouse = (): Point | null => {
    const page = area.mouse();
    const at = origin();
    return page && at ? { x: page.x - at.x, y: page.y - at.y } : null;
  };

  const hasCustomImage = () => Boolean(props.image && props.image.trim().length > 0);
  const currentMood = (): AvatarMood => props.mood ?? "awake";
  const resolved = () =>
    resolveBotBloub({
      id: props.seed,
      shape: props.shape,
      color: props.color,
      avatarStyle: props.style,
      avatarExpression: props.expression,
      avatarMaterial: props.material,
      avatarView: props.view,
    });

  const initResolved = untracked(resolved);
  const initMood = untracked(currentMood);
  const initPreviewState = untracked(() => props.previewState);
  const initDirective = resolveEffectiveDirective(initMood, initResolved.expression, false, initPreviewState);
  const phaseSec = seedPhase(props.seed);

  let engine: AvatarEngine | undefined;
  let simTime = initDirective.posterTime;
  let prevShape = initResolved.shape;
  let prevState = initDirective.state;
  let prevExpression = initDirective.expression;
  let prevView = initResolved.view;
  let prevMood = initMood;
  let prevHovered = false;
  let prevActionSeq = untracked(() => props.playAction?.seq ?? 0);
  let rafId: number | undefined;
  let lastRafMs: number | undefined;
  let lastPaintMs = 0;
  let animateRemainingMs = 0;

  const ensureEngine = (): AvatarEngine => {
    if (!engine) {
      const r = untracked(resolved);
      const d = resolveEffectiveDirective(untracked(currentMood), r.expression, false, untracked(() => props.previewState));
      engine = createEngine({
        state: d.state,
        shape: precomputedBloubShape(r.shape),
        face: bloubFaceFor(d.expression, r.view),
        now: 0,
      });
      simTime = d.continuous ? d.posterTime + phaseSec : d.posterTime;
    }
    return engine;
  };

  const sampleStatic = (r: ReturnType<typeof resolved>, d: BloubMoodDirective, size: number): RenderedBloub => {
    const staticEngine = createEngine({
      state: d.state,
      shape: precomputedBloubShape(r.shape),
      face: bloubFaceFor(d.expression, r.view),
      now: 0,
    });
    const t = d.posterTime;
    return { frame: staticEngine.sample(t, Math.max(12, size)), nowSec: t };
  };

  const rendered = signal<RenderedBloub>(
    untracked(hasCustomImage)
      ? { frame: sampleStatic(initResolved, initDirective, props.size).frame, nowSec: initDirective.posterTime }
      : sampleStatic(initResolved, initDirective, props.size),
  );

  const stopLoop = () => {
    if (rafId !== undefined) {
      cancelAnimationFrame(rafId);
      rafId = undefined;
    }
    lastRafMs = undefined;
    animateRemainingMs = 0;
  };

  const tick = (nowMs: number) => {
    rafId = undefined;
    if (untracked(hasCustomImage) || reduceMotion()) {
      stopLoop();
      return;
    }
    const r = untracked(resolved);
    const mood = untracked(currentMood);
    const at = untracked(mouse);
    const hovered = at !== null;
    const directive = resolveEffectiveDirective(mood, r.expression, hovered, untracked(() => props.previewState));

    // Cap sidebar avatars (<= 64pt) to ~30 fps for low power; larger previews stay silky at 60 fps.
    const minIntervalMs = props.size <= 64 ? 32 : 16;
    const dtMs = lastRafMs === undefined ? 16 : Math.min(64, Math.max(0, nowMs - lastRafMs));
    lastRafMs = nowMs;
    simTime += dtMs / 1000;
    if (animateRemainingMs > 0) {
      animateRemainingMs = Math.max(0, animateRemainingMs - dtMs);
    }

    const eng = ensureEngine();
    eng.setLook(directive.interactive ? pointerToBloubLook(at, props.size) : pointerToBloubLook(null, props.size));

    if (nowMs - lastPaintMs >= minIntervalMs || lastPaintMs === 0) {
      lastPaintMs = nowMs;
      rendered.set({
        frame: eng.sample(simTime, Math.max(12, props.size)),
        nowSec: simTime,
      });
    }

    const keepRunning = directive.continuous || animateRemainingMs > 0;
    if (keepRunning) {
      rafId = requestAnimationFrame(tick);
    } else {
      // Settle cleanly at 0 fps once gesture/pointer glide completes (keeping current gaze if hovered).
      lastRafMs = undefined;
      if (hovered && directive.interactive) {
        rendered.set({
          frame: eng.sample(simTime, Math.max(12, props.size)),
          nowSec: simTime,
        });
      } else {
        rendered.set(sampleStatic(r, directive, props.size));
      }
    }
  };

  const scheduleLoop = (durationMs = 0) => {
    if (durationMs > animateRemainingMs) {
      animateRemainingMs = durationMs;
    }
    if (rafId === undefined) {
      lastRafMs = undefined;
      rafId = requestAnimationFrame(tick);
    }
  };

  effect(() => {
    if (hasCustomImage()) {
      stopLoop();
      return;
    }
    const r = resolved();
    const mood = currentMood();
    const previewState = props.previewState;
    const playAction = props.playAction;
    const at = mouse();
    const hovered = at !== null;
    const reduced = reduceMotion();
    const directive = resolveEffectiveDirective(mood, r.expression, hovered, previewState);

    const moodChanged = mood !== prevMood;
    const hoverWoke = hovered && !prevHovered && directive.hoverWakeAction !== undefined;
    const hoverLeft = !hovered && prevHovered && directive.interactive;
    const manualActionTriggered = Boolean(playAction && playAction.seq !== prevActionSeq);
    const visualChanged =
      r.shape !== prevShape ||
      directive.state !== prevState ||
      directive.expression !== prevExpression ||
      r.view !== prevView;

    prevMood = mood;
    prevHovered = hovered;
    if (playAction) prevActionSeq = playAction.seq;

    if (reduced) {
      stopLoop();
      prevShape = r.shape;
      prevState = directive.state;
      prevExpression = directive.expression;
      prevView = r.view;
      engine = undefined;
      rendered.set(sampleStatic(r, directive, props.size));
      return;
    }

    const shouldAnimate =
      directive.continuous ||
      (directive.interactive && hovered) ||
      manualActionTriggered ||
      (moodChanged && directive.enterAction !== undefined) ||
      hoverWoke ||
      hoverLeft ||
      visualChanged;

    if (!shouldAnimate) {
      stopLoop();
      prevShape = r.shape;
      prevState = directive.state;
      prevExpression = directive.expression;
      prevView = r.view;
      rendered.set(sampleStatic(r, directive, props.size));
      return;
    }

    const eng = ensureEngine();
    if (r.shape !== prevShape) {
      eng.setShape(precomputedBloubShape(r.shape), simTime);
      prevShape = r.shape;
    }
    if (directive.expression !== prevExpression || r.view !== prevView) {
      eng.setFace(bloubFaceFor(directive.expression, r.view), simTime);
      prevExpression = directive.expression;
      prevView = r.view;
    }
    if (directive.state !== prevState) {
      eng.setState(directive.state, simTime);
      prevState = directive.state;
    }
    eng.setLook(directive.interactive ? pointerToBloubLook(at, props.size) : pointerToBloubLook(null, props.size));

    let windowMs = 0;
    if (manualActionTriggered && playAction) {
      eng.play(playAction.id, simTime);
      windowMs = GESTURE_WINDOW_MS;
    } else if (hoverWoke && directive.hoverWakeAction) {
      eng.play(directive.hoverWakeAction, simTime);
      windowMs = GESTURE_WINDOW_MS;
    } else if (moodChanged && directive.enterAction) {
      eng.play(directive.enterAction, simTime);
      windowMs = GESTURE_WINDOW_MS;
    } else if (visualChanged || hoverLeft || (directive.interactive && hovered)) {
      windowMs = TRANSITION_WINDOW_MS;
    }

    rendered.set({
      frame: eng.sample(simTime, Math.max(12, props.size)),
      nowSec: simTime,
    });
    if (directive.continuous || windowMs > 0) {
      scheduleLoop(windowMs);
    }
  });

  cleanup(() => {
    stopLoop();
  });

  return (
    <View
      ref={(n) => (node = n)}
      {...(props.hover ? {} : own.handlers)}
      class="relative shrink-0"
      style={{ width: props.size, height: props.size }}
    >
      <If
        when={hasCustomImage()}
        else={
          <Canvas
            testID="bot-avatar-bloub"
            style={{ width: props.size, height: props.size }}
            draw={(cx, size) => {
              const r = resolved();
              const d = resolveEffectiveDirective(currentMood(), r.expression, mouse() !== null, props.previewState);
              const current = rendered();
              drawBloubFrame2D(cx, current.frame, {
                size: Math.min(size.width, size.height),
                colorHex: r.color,
                material: r.material,
                offline: d.offline,
                nowSec: current.nowSec,
              });
            }}
          />
        }
      >
        <View
          testID="bot-avatar-custom-image"
          class="h-full w-full overflow-hidden rounded-full border bg-secondary"
          style={[
            { width: props.size, height: props.size, borderRadius: props.size / 2, borderColor: "rgba(0,0,0,0.08)" },
            currentMood() === "offline" && { opacity: 0.58 },
            (currentMood() === "working" || currentMood() === "reviewing" || currentMood() === "thinking" || currentMood() === "speaking") && {
              borderColor: props.color,
              borderWidth: 1.5,
            },
          ]}
        >
          <Image
            src={props.image ?? ""}
            accessibilityLabel="自定义 Bot 头像"
            class="h-full w-full object-cover"
            style={{ width: props.size, height: props.size }}
          />
        </View>
      </If>
    </View>
  );
}
