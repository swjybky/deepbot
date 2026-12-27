import { Canvas, cleanup, effect, Image, Path2D, reduceMotion, signal, untracked, View, type Accessor, type CanvasProps, type MouseEvent, type Point, type ViewRef } from "nsh";
import { avatarBodyPalette, avatarShape, avatarStyleOf, DEFAULT_AVATAR_STYLE, type AvatarShapeId, type AvatarStyleId } from "../theme/avatar";

type DrawContext = Parameters<CanvasProps["draw"]>[0];

const paths = new Map<string, Path2D>();
const pathOf = (d: string) => {
  let path = paths.get(d);
  if (!path) paths.set(d, (path = new Path2D(d)));
  return path;
};

/** Live visual state of a Bot avatar so quiet lists rest calmly while active bots feel lively. */
export type AvatarMood = "resting" | "awake" | "working" | "attention" | "offline";

/** Neutral friendly centered gaze for 2D awake icons (hover glides gently toward the pointer). */
export const REST_LOOK: Point = { x: 0, y: 0 };

/** Deterministic phase offset in [0, 2π) so sibling working/awake avatars never animate in lockstep. */
export function seedPhase(seed?: string): number {
  if (!seed) return 0;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 6283) / 1000;
}

/** Gentle horizontal scanning motion while a Bot is actively working on a task or replying. */
export function workingLook(timeSec: number, phaseOffset: number): Point {
  const phase = timeSec * 1.9 + phaseOffset;
  return {
    x: Math.sin(phase) * 0.48,
    y: Math.cos(phase * 2) * 0.08,
  };
}

export interface AvatarPoseTarget {
  look: Point;
  /** 0 = cozy standby resting expression, 1 = lively awake 2D expression. */
  openness: number;
  /** 0 = relaxed, 1 = focused working rhythm. */
  working: number;
  /** 0..1 warm cheek blush intensity (higher when peacefully resting or on blush style). */
  blush: number;
  /** 0..1 gentle rhythmic pulse used by working/attention accents. */
  pulse: number;
  attention: boolean;
  offline: boolean;
}

/** Resolves the target 2D facial posture from live Bot mood and pointer hover state. */
export function avatarMoodPose(
  mood: AvatarMood,
  mouse: Point | null,
  size: number,
  timeSec = 0,
  phaseOffset = 0,
): AvatarPoseTarget {
  if (mood === "offline") {
    return { look: { x: 0, y: 0 }, openness: 0, working: 0, blush: 0, pulse: 0, attention: false, offline: true };
  }
  if (mood === "resting") {
    if (mouse) {
      return { look: eyeLook(mouse, size), openness: 1, working: 0, blush: 0.28, pulse: 0, attention: false, offline: false };
    }
    return { look: REST_LOOK, openness: 0, working: 0, blush: 0.85, pulse: 0, attention: false, offline: false };
  }
  if (mood === "working") {
    const pulse = 0.5 + 0.5 * Math.sin(timeSec * 3.2 + phaseOffset);
    if (mouse) {
      return { look: eyeLook(mouse, size), openness: 1, working: 0.4, blush: 0.15, pulse, attention: false, offline: false };
    }
    return { look: workingLook(timeSec, phaseOffset), openness: 1, working: 1, blush: 0.12, pulse, attention: false, offline: false };
  }
  if (mood === "attention") {
    return {
      look: mouse ? eyeLook(mouse, size) : REST_LOOK,
      openness: 1,
      working: 0,
      blush: 0.24,
      pulse: 1,
      attention: true,
      offline: false,
    };
  }
  return {
    look: mouse ? eyeLook(mouse, size) : REST_LOOK,
    openness: 1,
    working: 0,
    blush: 0.24,
    pulse: 0,
    attention: false,
    offline: false,
  };
}

/** Exact 2D flat geometric light-pill eye geometry in 48×48 coordinates (zero eyeballs/irises/pupils). */
export interface RobotEyeLayout {
  centerX: number;
  centerY: number;
  gap: number;
  width: number;
  height: number;
  radius: number;
  alpha: number;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/**
 * Computes pure 2D geometric eye dimensions for `dot`, `visor`, and `pixel` styles.
 * Resting smoothly morphs into plump cozy horizontal standby pills (never spooky thin arcs),
 * while awake opens into clean friendly light dots.
 */
export function robotEyeLayout(
  style: Extract<AvatarStyleId, "dot" | "visor" | "pixel">,
  lookX: number,
  lookY: number,
  size: number,
  openness: number,
  working = 0,
  offline = false,
): RobotEyeLayout {
  const isSmall = size <= 34;
  const open = clamp01(openness);
  const work = clamp01(working);

  if (offline) {
    return {
      centerX: 24,
      centerY: 24.8,
      gap: style === "visor" ? 0 : 6.0,
      width: style === "visor" ? 6.2 : 2.6,
      height: style === "visor" ? 1.7 : 2.6,
      radius: style === "pixel" ? 0.6 : 1.3,
      alpha: style === "visor" ? 0.36 : 0.46,
    };
  }

  if (style === "visor") {
    const shiftX = lookX * 2.2 * open;
    const shiftY = lookY * 1.1 * open;
    const awakeW = isSmall ? 4.0 : 3.7;
    const awakeH = (isSmall ? 5.2 : 5.0) * (1 - work * 0.14);
    const width = lerp(4.7, awakeW, open);
    const height = lerp(1.9, awakeH, open);
    return {
      centerX: 24 + shiftX,
      centerY: 24.6 + shiftY + (1 - open) * 0.35,
      gap: 4.9,
      width,
      height,
      radius: Math.min(width, height) / 2,
      alpha: lerp(0.80, 0.98, open),
    };
  }

  if (style === "pixel") {
    const shiftX = lookX * 2.5 * open;
    const shiftY = lookY * 1.6 * open;
    const awakeW = isSmall ? 5.2 : 4.8;
    const awakeH = (isSmall ? 5.2 : 4.8) * (1 - work * 0.12);
    const width = lerp(5.4, awakeW, open);
    const height = lerp(2.1, awakeH, open);
    return {
      centerX: 24 + shiftX,
      centerY: 24.4 + shiftY + (1 - open) * 0.65,
      gap: 6.3,
      width,
      height,
      radius: lerp(0.35, 0.45, open),
      alpha: lerp(0.88, 0.98, open),
    };
  }

  // Default "dot": plump flat 2D pure-white bean dots when awake, cozy rounded standby pills when resting.
  const shiftX = lookX * 2.7 * open;
  const shiftY = lookY * 1.8 * open;
  const awakeW = isSmall ? 5.0 : 4.6;
  const awakeH = (isSmall ? 6.8 : 6.4) * (1 - work * 0.14);
  const width = lerp(5.0, awakeW, open);
  const height = lerp(2.2, awakeH, open);
  return {
    centerX: 24 + shiftX,
    centerY: 24.3 + shiftY + (1 - open) * 0.7,
    gap: isSmall ? 6.1 : 5.9,
    width,
    height,
    radius: Math.min(width, height) / 2,
    alpha: lerp(0.88, 0.98, open),
  };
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
 * Where the 2D face shifts with the mouse at `mouse` (in the avatar's coordinates; null while
 * outside the area) for an avatar of `size`: centered at rest, gliding gently toward the pointer on hover.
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

/** Where the face offset is and how fast it moves, in look units (`eyeLook`) per second. */
export interface Glide { x: number; y: number; vx: number; vy: number }

/** Scalar critically damped spring state (used for smooth resting/awake morphing and blush). */
export interface Spring1D { v: number; vel: number }

/** Steps a 1D critically damped spring toward `target` without overshooting. */
export function glide1D(s: Spring1D, target: number, dt: number, stiffness: number): Spring1D {
  let { v, vel } = s;
  for (let left = dt; left > 0; left -= 8) {
    const h = Math.min(8, left) / 1000;
    vel += (stiffness ** 2 * (target - v) - 2 * stiffness * vel) * h;
    v += vel * h;
  }
  return { v, vel };
}

/**
 * The face offset `dt` ms later, pulled toward `target` by a critically damped spring of `stiffness`
 * (rad/s): sets off gently, speeds up, then settles without overshooting.
 */
export function glide(g: Glide, target: Point, dt: number, stiffness: number): Glide {
  let { x, y, vx, vy } = g;
  for (let left = dt; left > 0; left -= 8) {
    const h = Math.min(8, left) / 1000;
    vx += (stiffness ** 2 * (target.x - x) - 2 * stiffness * vx) * h;
    vy += (stiffness ** 2 * (target.y - y) - 2 * stiffness * vy) * h;
    x += vx * h;
    y += vy * h;
  }
  return { x, y, vx, vy };
}

const EYES_FOLLOW = 18;
const EYES_RETURN = 6;
const LID_OPEN = 15;
const LID_CLOSE = 8.5;
const BLINK_DURATION_MS = 150;

interface RenderedPose {
  x: number;
  y: number;
  openness: number;
  working: number;
  blush: number;
  pulse: number;
  attention: boolean;
  offline: boolean;
}

function drawFourPointStar(cx: DrawContext, x: number, y: number, outerR: number, innerR: number) {
  cx.beginPath();
  cx.moveTo(x, y - outerR);
  cx.quadraticCurveTo(x + innerR * 0.45, y - innerR * 0.45, x + outerR, y);
  cx.quadraticCurveTo(x + innerR * 0.45, y + innerR * 0.45, x, y + outerR);
  cx.quadraticCurveTo(x - innerR * 0.45, y + innerR * 0.45, x - outerR, y);
  cx.quadraticCurveTo(x - innerR * 0.45, y - innerR * 0.45, x, y - outerR);
  cx.closePath();
  cx.fill();
}

function drawCheeks(cx: DrawContext, color: string, alpha: number, centerX: number, y: number, spread: number, pixel = false) {
  if (alpha <= 0.02) return;
  cx.save();
  cx.globalAlpha = clamp01(alpha);
  cx.fillStyle = color;
  for (const side of [-1, 1]) {
    const x = centerX + side * spread;
    if (pixel) {
      cx.beginPath();
      cx.roundRect(x - 1.4, y - 0.9, 2.8, 1.8, 0.45);
      cx.fill();
    } else {
      cx.beginPath();
      cx.ellipse(x, y, 2.7, 1.55, 0, 0, Math.PI * 2);
      cx.fill();
    }
  }
  cx.restore();
}

export interface BotAvatarProps {
  shape: AvatarShapeId;
  color: string;
  /** Built-in cute 2D avatar style (`dot`, `minimal`, `blush`, `spark`, `visor`, `pixel`). Defaults to `"dot"`. */
  style?: AvatarStyleId | string | undefined;
  /** Optional custom local avatar image data URI; when present, replaces the built-in 2D vector avatar. */
  image?: string | undefined;
  /** Points: 30 header pill, 42 list row, 40 picker, 64 pinned tile, 84 info panel, 120 create dialog. */
  size: number;
  /** Live posture (`resting` uses warm cozy standby expression, `working` scans calmly, `awake`/`attention` stay lively). Defaults to `awake`. */
  mood?: AvatarMood;
  /** Stable identifier (e.g. bot id) to stagger working motion and gentle blinks across siblings. */
  seed?: string;
  /** The background behind the avatar whose mouse the icon follows; the avatar itself if left out. */
  hover?: AvatarHover;
}

/** A bot's avatar: either a crisp circular custom local image, or a cute 2D flat/light-texture robot/no-eye mascot. */
export function BotAvatar(props: BotAvatarProps) {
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
  const mouse = () => {
    const page = area.mouse();
    const at = origin();
    return page && at ? { x: page.x - at.x, y: page.y - at.y } : null;
  };
  const currentMood = (): AvatarMood => props.mood ?? "awake";
  const currentStyle = (): AvatarStyleId => avatarStyleOf(props.style ?? DEFAULT_AVATAR_STYLE);
  const hasCustomImage = () => Boolean(props.image && props.image.trim().length > 0);
  const phaseOffset = () => seedPhase(props.seed);

  const initialPose = avatarMoodPose(untracked(currentMood), null, props.size, 0, untracked(phaseOffset));
  const pose = signal<RenderedPose>({
    x: initialPose.look.x,
    y: initialPose.look.y,
    openness: initialPose.openness,
    working: initialPose.working,
    blush: initialPose.blush,
    pulse: initialPose.pulse,
    attention: initialPose.attention,
    offline: initialPose.offline,
  });

  let eyes: Glide = { x: initialPose.look.x, y: initialPose.look.y, vx: 0, vy: 0 };
  let openSpring: Spring1D = { v: initialPose.openness, vel: 0 };
  let workSpring: Spring1D = { v: initialPose.working, vel: 0 };
  let blushSpring: Spring1D = { v: initialPose.blush, vel: 0 };
  let blinkMs: number | undefined;
  let blinkTimer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let last: number | undefined;

  const springSettled = (s: Spring1D, target: number) => Math.abs(target - s.v) < 1e-3 && Math.abs(s.vel) < 1e-2;
  const lookSettled = (g: Glide, target: Point) =>
    Math.hypot(target.x - g.x, target.y - g.y) < 1e-3 && Math.hypot(g.vx, g.vy) < 1e-2;

  const tick = (time: number) => {
    if (untracked(hasCustomImage)) {
      frame = last = undefined;
      return;
    }
    const at = untracked(mouse);
    const mood = untracked(currentMood);
    const target = avatarMoodPose(mood, at, props.size, time / 1000, untracked(phaseOffset));
    const dt = Math.min(64, last === undefined ? 16 : Math.max(0, time - last));

    eyes = glide(eyes, target.look, dt, at || mood === "working" ? EYES_FOLLOW : EYES_RETURN);
    openSpring = glide1D(openSpring, target.openness, dt, target.openness >= openSpring.v ? LID_OPEN : LID_CLOSE);
    workSpring = glide1D(workSpring, target.working, dt, 12);
    blushSpring = glide1D(blushSpring, target.blush, dt, 9);

    let blinkFactor = 0;
    if (blinkMs !== undefined) {
      blinkMs += dt;
      if (blinkMs >= BLINK_DURATION_MS) {
        blinkMs = undefined;
      } else {
        blinkFactor = Math.sin((blinkMs / BLINK_DURATION_MS) * Math.PI);
      }
    }

    const continuous = mood === "working" && !at;
    const allSettled =
      !continuous &&
      blinkMs === undefined &&
      lookSettled(eyes, target.look) &&
      springSettled(openSpring, target.openness) &&
      springSettled(workSpring, target.working) &&
      springSettled(blushSpring, target.blush);

    if (allSettled) {
      eyes = { x: target.look.x, y: target.look.y, vx: 0, vy: 0 };
      openSpring = { v: target.openness, vel: 0 };
      workSpring = { v: target.working, vel: 0 };
      blushSpring = { v: target.blush, vel: 0 };
      frame = last = undefined;
    } else {
      last = time;
      frame = requestAnimationFrame(tick);
    }

    const effectiveOpen = clamp01(openSpring.v * (1 - blinkFactor * 0.85));
    pose.set({
      x: eyes.x,
      y: eyes.y,
      openness: effectiveOpen,
      working: clamp01(workSpring.v),
      blush: clamp01(blushSpring.v),
      pulse: target.pulse,
      attention: target.attention,
      offline: target.offline,
    });
  };

  // Gentle occasional blink only for open unhovered dot/visor/pixel styles (0 fps between blinks).
  effect(() => {
    clearTimeout(blinkTimer);
    blinkTimer = undefined;
    if (hasCustomImage()) return;
    const style = currentStyle();
    if (style === "minimal" || style === "blush" || style === "spark") return;
    const mood = currentMood();
    const hovered = mouse() !== null;
    if (reduceMotion() || hovered || (mood !== "awake" && mood !== "attention")) return;
    const phase = phaseOffset();
    const nextDelay = () => 5200 + Math.round((Math.sin(phase + Date.now() * 0.0003) * 0.5 + 0.5) * 3400);
    const arm = () => {
      blinkTimer = setTimeout(() => {
        if (reduceMotion() || untracked(hasCustomImage) || untracked(mouse) !== null) return;
        const m = untracked(currentMood);
        if (m !== "awake" && m !== "attention") return;
        blinkMs = 0;
        last = undefined;
        frame ??= requestAnimationFrame(tick);
        arm();
      }, nextDelay());
    };
    arm();
  });

  effect(() => {
    if (hasCustomImage()) {
      cancelAnimationFrame(frame);
      frame = last = undefined;
      blinkMs = undefined;
      return;
    }
    const mood = currentMood();
    const at = mouse();
    const phase = phaseOffset();
    const target = avatarMoodPose(mood, at, props.size, 0, phase);
    if (reduceMotion()) {
      cancelAnimationFrame(frame);
      frame = last = undefined;
      blinkMs = undefined;
      eyes = { x: target.look.x, y: target.look.y, vx: 0, vy: 0 };
      openSpring = { v: target.openness, vel: 0 };
      workSpring = { v: target.working, vel: 0 };
      blushSpring = { v: target.blush, vel: 0 };
      const prev = untracked(pose);
      if (
        prev.x !== target.look.x ||
        prev.y !== target.look.y ||
        prev.openness !== target.openness ||
        prev.working !== target.working ||
        prev.blush !== target.blush ||
        prev.attention !== target.attention ||
        prev.offline !== target.offline
      ) {
        pose.set({
          x: target.look.x,
          y: target.look.y,
          openness: target.openness,
          working: target.working,
          blush: target.blush,
          pulse: target.pulse,
          attention: target.attention,
          offline: target.offline,
        });
      }
      return;
    }
    const continuous = mood === "working" && !at;
    const alreadySettled =
      !continuous &&
      blinkMs === undefined &&
      lookSettled(eyes, target.look) &&
      springSettled(openSpring, target.openness) &&
      springSettled(workSpring, target.working) &&
      springSettled(blushSpring, target.blush);
    if (alreadySettled) return;
    frame ??= requestAnimationFrame(tick);
  });

  cleanup(() => {
    cancelAnimationFrame(frame);
    clearTimeout(blinkTimer);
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
          <>
            <Canvas
              style={{ width: props.size, height: props.size }}
              draw={(cx, size) => {
                const shape = avatarShape(props.shape);
                const palette = avatarBodyPalette(props.color);
                const path = pathOf(shape.d);
                const unit = size.width / 48;
                const drawBody = () => {
                  cx.save();
                  if (shape.rotate) {
                    cx.translate(24, 24);
                    cx.rotate((shape.rotate * Math.PI) / 180);
                    cx.translate(-24, -24);
                  }
                  cx.fill(path);
                  if (shape.strokeWidth) {
                    cx.lineWidth = shape.strokeWidth;
                    cx.lineJoin = "round";
                    cx.stroke(pathOf(shape.body));
                  }
                  cx.restore();
                };
                cx.scale(unit, size.height / 48);
                cx.translate(0, 2.5);

                // Crisp 2D flat/light-texture body gradient (zero heavy 3D rubbery jelly shadows).
                const fillGrad = cx.createLinearGradient(0, 4, 0, 45);
                fillGrad.addColorStop(0, palette.top);
                fillGrad.addColorStop(0.55, palette.mid);
                fillGrad.addColorStop(1, palette.bottom);
                cx.fillStyle = fillGrad;
                cx.strokeStyle = fillGrad;
                drawBody();

                // Clean 2D sticker top-edge light band & soft bottom grounding band clipped inside silhouette.
                cx.save();
                cx.globalCompositeOperation = "source-atop";
                const topSheen = cx.createLinearGradient(0, 2, 0, 20);
                topSheen.addColorStop(0, palette.rim);
                topSheen.addColorStop(0.6, "rgba(255,255,255,0.06)");
                topSheen.addColorStop(1, "rgba(255,255,255,0)");
                cx.fillStyle = topSheen;
                cx.fillRect(-4, -4, 56, 26);

                const bottomShade = cx.createLinearGradient(0, 35, 0, 46);
                bottomShade.addColorStop(0, "rgba(18,20,36,0)");
                bottomShade.addColorStop(1, "rgba(18,20,36,0.10)");
                cx.fillStyle = bottomShade;
                cx.fillRect(-4, 34, 56, 16);

                if (currentMood() === "offline") {
                  cx.fillStyle = "rgba(244,245,248,0.24)";
                  cx.fillRect(-4, -4, 56, 56);
                }
                cx.restore();
              }}
            />
            <Canvas
              class="pointer-events-none absolute inset-0"
              style={{ width: props.size, height: props.size }}
              draw={(cx, size) => {
                const unit = size.width / 48;
                cx.scale(unit, size.height / 48);
                cx.translate(0, 2.5);

                const p = pose();
                const style = currentStyle();
                const palette = avatarBodyPalette(props.color);

                if (style === "minimal") {
                  // No-eye minimalist 2D enamel gleam.
                  const alpha = p.offline ? 0.24 : lerp(0.38, 0.58, p.openness);
                  cx.save();
                  cx.translate(15.2 + p.x * 0.9, 17.4 + p.y * 0.7);
                  cx.rotate(-0.55);
                  cx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
                  cx.beginPath();
                  cx.roundRect(-2.6, -1.0, 5.2, 2.0, 1.0);
                  cx.fill();
                  cx.beginPath();
                  cx.arc(4.2, 0, 1.05, 0, Math.PI * 2);
                  cx.fill();
                  cx.restore();

                  if (p.working > 0.15 && !p.offline) {
                    // Subtle 3-dot working pulse centered cleanly without adding eyes.
                    cx.save();
                    for (const idx of [-1, 0, 1]) {
                      const wave = 0.5 + 0.5 * Math.sin(p.pulse * Math.PI * 2 - idx * 0.9);
                      cx.fillStyle = `rgba(255,255,255,${(0.35 + 0.55 * wave * p.working).toFixed(3)})`;
                      cx.beginPath();
                      cx.arc(24 + idx * 4.4, 26.2 - wave * 0.7 * p.working, 1.35, 0, Math.PI * 2);
                      cx.fill();
                    }
                    cx.restore();
                  } else if (p.attention && !p.offline) {
                    cx.fillStyle = "rgba(255,255,255,0.88)";
                    drawFourPointStar(cx, 32.5, 16.5, 2.8, 0.9);
                  }
                  return;
                }

                if (style === "blush") {
                  // No-eye kawaii plushie cheeks + tiny gentle smile dimple.
                  const shiftX = p.x * 1.9;
                  const shiftY = p.y * 1.3 + (p.working > 0.1 ? (p.pulse - 0.5) * 1.1 * p.working : 0);
                  const cheekAlpha = p.offline ? 0.28 : lerp(0.86, 1.0, p.openness);
                  drawCheeks(cx, palette.cheeks, cheekAlpha, 24 + shiftX, 25.8 + shiftY, 8.2, false);

                  const smileAlpha = p.offline ? 0.42 : lerp(0.76, 0.94, p.openness);
                  const dip = p.offline ? 0.5 : lerp(1.35, 2.0, p.openness);
                  const sy = 25.6 + shiftY + (1 - p.openness) * 0.4;
                  cx.save();
                  cx.strokeStyle = `rgba(255,255,255,${smileAlpha.toFixed(3)})`;
                  cx.lineWidth = props.size <= 34 ? 2.1 : 1.9;
                  cx.lineCap = "round";
                  cx.beginPath();
                  cx.moveTo(24 + shiftX - 2.6, sy);
                  cx.quadraticCurveTo(24 + shiftX, sy + dip, 24 + shiftX + 2.6, sy);
                  cx.stroke();
                  cx.restore();
                  return;
                }

                if (style === "spark") {
                  // No-eye crisp 2D four-point sparkle emblem + companion dot.
                  const shiftX = p.x * 2.1;
                  const shiftY = p.y * 1.5;
                  const scale = p.offline
                    ? 0.76
                    : lerp(0.84, 1.0, p.openness) * (1 + (p.pulse - 0.5) * 0.14 * p.working);
                  const alpha = p.offline ? 0.44 : lerp(0.78, 0.96, p.openness);
                  cx.save();
                  cx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
                  drawFourPointStar(cx, 23.4 + shiftX, 25.0 + shiftY, 6.2 * scale, 2.1 * scale);
                  cx.beginPath();
                  cx.arc(23.4 + shiftX + 6.4 * scale, 25.0 + shiftY - 5.2 * scale, 1.35 * scale, 0, Math.PI * 2);
                  cx.fill();
                  cx.restore();
                  return;
                }

                if (style === "visor") {
                  // Cute 2D rounded robot visor screen + flat glowing pastel LED light pills.
                  const layout = robotEyeLayout("visor", p.x, p.y, props.size, p.openness, p.working, p.offline);
                  const visorX = 24 + p.x * 1.1 * p.openness;
                  const visorY = 24.6 + p.y * 0.8 * p.openness;
                  const vw = 23.6;
                  const vh = 11.4;
                  const vr = vh / 2;

                  cx.save();
                  cx.fillStyle = palette.visorBg;
                  cx.beginPath();
                  cx.roundRect(visorX - vw / 2, visorY - vh / 2, vw, vh, vr);
                  cx.fill();
                  cx.strokeStyle = palette.visorBorder;
                  cx.lineWidth = 0.75;
                  cx.stroke();

                  // Tiny clean 2D glass reflection pill on the visor top-left.
                  cx.fillStyle = "rgba(255,255,255,0.16)";
                  cx.beginPath();
                  cx.roundRect(visorX - vw / 2 + 2.6, visorY - vh / 2 + 1.5, 4.4, 1.2, 0.6);
                  cx.fill();

                  // Flat 2D LED eyes inside the visor (zero eyeballs).
                  cx.fillStyle = `rgba(232,250,255,${layout.alpha.toFixed(3)})`;
                  if (p.offline) {
                    cx.beginPath();
                    cx.roundRect(
                      layout.centerX - layout.width / 2,
                      layout.centerY - layout.height / 2,
                      layout.width,
                      layout.height,
                      layout.radius,
                    );
                    cx.fill();
                  } else {
                    for (const side of [-1, 1]) {
                      const ex = layout.centerX + side * layout.gap;
                      cx.beginPath();
                      cx.roundRect(
                        ex - layout.width / 2,
                        layout.centerY - layout.height / 2,
                        layout.width,
                        layout.height,
                        layout.radius,
                      );
                      cx.fill();
                    }
                  }
                  cx.restore();
                  return;
                }

                if (style === "pixel") {
                  // Cute 2D retro-pixel light eyes (crisp square blocks + pixel notch) + pixel cheeks.
                  const layout = robotEyeLayout("pixel", p.x, p.y, props.size, p.openness, p.working, p.offline);
                  if (!p.offline) {
                    drawCheeks(cx, palette.cheeks, 0.48 + 0.52 * p.blush, layout.centerX, layout.centerY + 4.3, 9.8, true);
                  }
                  cx.save();
                  cx.fillStyle = `rgba(255,255,255,${layout.alpha.toFixed(3)})`;
                  for (const side of [-1, 1]) {
                    const ex = layout.centerX + side * layout.gap;
                    cx.beginPath();
                    cx.roundRect(
                      ex - layout.width / 2,
                      layout.centerY - layout.height / 2,
                      layout.width,
                      layout.height,
                      layout.radius,
                    );
                    cx.fill();
                    // Tiny contrasting retro pixel corner notch when awake for unmistakable pixel-art charm.
                    if (!p.offline && p.openness > 0.55) {
                      cx.fillStyle = palette.mid;
                      cx.fillRect(ex + layout.width / 2 - 1.5, layout.centerY - layout.height / 2, 1.5, 1.5);
                      cx.fillStyle = `rgba(255,255,255,${layout.alpha.toFixed(3)})`;
                    }
                  }
                  cx.restore();
                  return;
                }

                // Default "dot": crisp flat 2D pure-white bean eyes + soft pastel cheeks.
                const layout = robotEyeLayout("dot", p.x, p.y, props.size, p.openness, p.working, p.offline);
                if (!p.offline) {
                  drawCheeks(cx, palette.cheeks, 0.35 + 0.65 * p.blush, layout.centerX, layout.centerY + 4.3, 9.6, false);
                }
                cx.save();
                cx.fillStyle = `rgba(255,255,255,${layout.alpha.toFixed(3)})`;
                for (const side of [-1, 1]) {
                  const ex = layout.centerX + side * layout.gap;
                  cx.beginPath();
                  cx.roundRect(
                    ex - layout.width / 2,
                    layout.centerY - layout.height / 2,
                    layout.width,
                    layout.height,
                    layout.radius,
                  );
                  cx.fill();
                }
                cx.restore();
              }}
            />
          </>
        }
      >
        <View
          testID="bot-avatar-custom-image"
          class="h-full w-full overflow-hidden rounded-full border bg-secondary"
          style={[
            { width: props.size, height: props.size, borderRadius: props.size / 2, borderColor: "rgba(0,0,0,0.08)" },
            currentMood() === "offline" && { opacity: 0.58 },
            currentMood() === "working" && { borderColor: props.color, borderWidth: 1.5 },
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
