import { Canvas, cleanup, effect, Path2D, reduceMotion, signal, untracked, View, type Accessor, type MouseEvent, type Point, type ViewRef } from "nsh";
import { avatarShape, type AvatarShapeId } from "../theme/avatar";

const paths = new Map<string, Path2D>();
const pathOf = (d: string) => {
  let path = paths.get(d);
  if (!path) paths.set(d, (path = new Path2D(d)));
  return path;
};

const deepenedColors = new Map<string, string>();
/** `hex` (#RRGGBB) deeper and more saturated, as seen through thick jelly: each channel partly multiplied by itself. */
function deepen(hex: string): string {
  const hit = deepenedColors.get(hex);
  if (hit) return hit;
  const n = parseInt(hex.slice(1), 16);
  const c = (v: number) => Math.round(v * (0.62 + 0.38 * (v / 255)));
  const out = `rgb(${c(n >> 16)},${c((n >> 8) & 255)},${c(n & 255)})`;
  deepenedColors.set(hex, out);
  return out;
}

/** 3D anime iris color tokens harmonized to a bot's body color. */
export interface AnimeIrisPalette {
  top: string;
  mid: string;
  crescent: string;
  crescentCore: string;
  lidShadow: string;
}

const irisPalettes = new Map<string, AnimeIrisPalette>();
/** Derives deep indigo/hue-tinted iris, luminous anime lower crescent, and upper-lid shadow for any bot hex color. */
export function animeIrisPalette(hex: string): AnimeIrisPalette {
  const hit = irisPalettes.get(hex);
  if (hit) return hit;
  const raw = /^#[0-9a-f]{6}$/i.test(hex) ? hex : "#8B5CF6";
  const n = parseInt(raw.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

  let out: AnimeIrisPalette;
  if (chroma < 22) {
    // Achromatic (black/gray) bots use a crystal lavender-indigo iris so the lower crescent still sparkles.
    out = {
      top: "rgb(18,10,46)",
      mid: "rgb(48,26,112)",
      crescent: "rgb(156,122,255)",
      crescentCore: "rgb(224,210,255)",
      lidShadow: "rgba(74,56,132,0.16)",
    };
  } else {
    const mixWhite = (v: number, w: number) => clamp(v * (1 - w) + 255 * w);
    out = {
      top: `rgb(${clamp(r * 0.14 + 12)},${clamp(g * 0.10 + 7)},${clamp(b * 0.18 + 20)})`,
      mid: `rgb(${clamp(r * 0.42 + 16)},${clamp(g * 0.34 + 12)},${clamp(b * 0.48 + 28)})`,
      crescent: `rgb(${mixWhite(r, 0.44)},${mixWhite(g, 0.44)},${mixWhite(b, 0.44)})`,
      crescentCore: `rgb(${mixWhite(r, 0.76)},${mixWhite(g, 0.76)},${mixWhite(b, 0.76)})`,
      lidShadow: `rgba(${clamp(r * 0.45 + 32)},${clamp(g * 0.35 + 24)},${clamp(b * 0.55 + 48)},0.16)`,
    };
  }
  irisPalettes.set(hex, out);
  return out;
}

/** Live visual state of a Bot avatar so quiet lists rest calmly instead of all staring at the user. */
export type AvatarMood = "resting" | "awake" | "working" | "attention" | "offline";

/** Default resting gaze for awake open eyes: playful diagonal up-right look, never staring dead-on. */
export const REST_LOOK: Point = { x: 0.58, y: -0.42 };
const ATTENTION_LOOK: Point = { x: 0.64, y: -0.44 };

/** Deterministic phase offset in [0, 2π) so sibling working/awake avatars never animate in robotic lockstep. */
export function seedPhase(seed?: string): number {
  if (!seed) return 0;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 6283) / 1000;
}

/** Calm downward reading/scanning gaze while a Bot is actively working on a task or replying. */
export function workingLook(timeSec: number, phaseOffset: number): Point {
  const phase = timeSec * 1.85 + phaseOffset;
  return {
    x: Math.sin(phase) * 0.56,
    y: 0.42 + Math.cos(phase * 0.5) * 0.06,
  };
}

export interface AvatarPoseTarget {
  look: Point;
  /** 0 = peacefully closed smiling crescent (◠ ◠) or offline lid, 1 = fully open 3D anime capsule eyes. */
  openness: number;
  /** 0 = relaxed open eyes, 1 = studious half-lidded focus while working. */
  focusLid: number;
  /** 0..1 whisper-soft cheek warmth while peacefully resting. */
  blush: number;
  offline: boolean;
}

/** Resolves the target facial posture from live Bot mood and pointer hover state. */
export function avatarMoodPose(
  mood: AvatarMood,
  mouse: Point | null,
  size: number,
  timeSec = 0,
  phaseOffset = 0,
): AvatarPoseTarget {
  if (mood === "offline") {
    return { look: { x: 0, y: 0 }, openness: 0, focusLid: 0, blush: 0, offline: true };
  }
  if (mood === "resting") {
    if (mouse) {
      return { look: eyeLook(mouse, size), openness: 1, focusLid: 0, blush: 0, offline: false };
    }
    return { look: REST_LOOK, openness: 0, focusLid: 0, blush: 0.78, offline: false };
  }
  if (mood === "working") {
    if (mouse) {
      return { look: eyeLook(mouse, size), openness: 1, focusLid: 0.22, blush: 0, offline: false };
    }
    return { look: workingLook(timeSec, phaseOffset), openness: 1, focusLid: 0.85, blush: 0, offline: false };
  }
  if (mood === "attention") {
    return {
      look: mouse ? eyeLook(mouse, size) : ATTENTION_LOOK,
      openness: 1,
      focusLid: 0,
      blush: 0,
      offline: false,
    };
  }
  return {
    look: mouse ? eyeLook(mouse, size) : REST_LOOK,
    openness: 1,
    focusLid: 0,
    blush: 0,
    offline: false,
  };
}

/** Exact vertical capsule geometry and dual-layer parallax pupil placement in 48×48 grid coordinates. */
export interface CapsuleEyeGeometry {
  /** Local horizontal offset from the eye pair center (before applying `tiltRad`). */
  offsetX: number;
  w: number;
  h: number;
  pupilOffsetX: number;
  pupilOffsetY: number;
  pupilRx: number;
  pupilRy: number;
  showSecondarySparkle: boolean;
}

export interface CapsuleEyePair {
  centerX: number;
  centerY: number;
  /** Subtle 3D spherical face-pitch tilt in radians (counterclockwise when gazing diagonally up-right). */
  tiltRad: number;
  eyes: [CapsuleEyeGeometry, CapsuleEyeGeometry];
}

export interface ClosedEyeCurve {
  gap: number;
  halfWidth: number;
  controlOffsetX: number;
  endpointY: number;
  /** Control-point Y in 48×48 grid units (< endpointY curves upward into a smiling crescent ◠ ◠). */
  controlY: number;
  /** Midpoint (t = 0.5) Y of the symmetric cubic bezier arc. */
  apexY: number;
  strokeWidth: number;
  glowWidth: number;
  alpha: number;
}

/**
 * Computes closed-eye cubic bezier geometry in 48×48 grid units.
 * Resting bots curve gently upward into smiling crescents (◠ ◠) and flatten smoothly as they open;
 * offline bots keep a muted, slightly drooping lid.
 */
export function closedEyeCurve(size: number, openness: number, offline: boolean): ClosedEyeCurve {
  const isSmall = size <= 34;
  const unfold = Math.max(0, Math.min(1, openness / 0.24));
  const gap = isSmall ? 6.5 : 6.38;
  const halfWidth = offline ? 3.0 : 3.2;
  const controlOffsetX = offline ? 1.1 : 1.25;
  const endpointY = offline ? 24.4 - unfold * 0.4 : 25.8 - unfold * 1.15;
  const controlOffsetY = (offline ? 0.45 : -2.85) * (1 - unfold);
  const controlY = endpointY + controlOffsetY;
  return {
    gap,
    halfWidth,
    controlOffsetX,
    endpointY,
    controlY,
    apexY: endpointY + 0.75 * controlOffsetY,
    strokeWidth: (offline ? (isSmall ? 2.8 : 2.6) : (isSmall ? 2.5 : 2.35)) + unfold * 0.7,
    glowWidth: (isSmall ? 4.0 : 3.8) + unfold * 0.5,
    alpha: offline ? 0.65 : 0.95,
  };
}

/** Computes left/right vertical capsule eyes (keeping the signature pill silhouette) with parallax 3D anime pupils and spherical gaze tilt. */
export function capsuleEyeLayout(
  lookX: number,
  lookY: number,
  size: number,
  openness = 1,
  focusLid = 0,
): CapsuleEyePair {
  const isSmall = size <= 34;
  const open = Math.max(0, Math.min(1, openness));
  const focus = Math.max(0, Math.min(1, focusLid));
  const baseW = isSmall ? 5.8 : 5.4;
  const fullH = (isSmall ? 9.4 : 9.2) * (1 - 0.13 * Math.abs(lookY));
  const h = Math.max(2.4, fullH * open * (1 - focus * 0.23));
  const gap = (isSmall ? 6.55 : 6.38) * (1 - 0.15 * Math.abs(lookX) * open);
  const centerX = 24 + lookX * 3.5 * open;
  const centerY = 23.8 + (1 - open) * 1.1 + lookY * 2.7 * open;
  // Damp tilt while working so focused eyes stay poised and studious rather than worried.
  const tiltRad = Math.max(-0.22, Math.min(0.22, lookX * lookY * 0.72 * open * (1 - focus * 0.65)));
  const showSecondarySparkle = size >= 44;

  const makeSide = (side: -1 | 1): CapsuleEyeGeometry => {
    const offsetX = side * gap;
    const w = baseW * (1 - 0.23 * Math.max(0, side * lookX));
    const pupilRx = w * 0.37;
    const pupilRy = Math.max(pupilRx * 0.85, fullH * 0.31);
    return {
      offsetX,
      w,
      h,
      pupilOffsetX: offsetX + lookX * (w * 0.24),
      pupilOffsetY: lookY * (h * 0.19) + focus * 0.32,
      pupilRx,
      pupilRy,
      showSecondarySparkle,
    };
  };
  return { centerX, centerY, tiltRad, eyes: [makeSide(-1), makeSide(1)] };
}

/** The area an avatar's eyes follow the mouse in: the row, tile or button behind it. */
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
 * Where the eyes look with the mouse at `mouse` (in the avatar's coordinates; null while it is
 * outside the area) for an avatar of `size`: `REST_LOOK` (diagonally up-right) at rest, or
 * turning toward the mouse while hovered.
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

/** Where the eyes are and how fast they move, in look units (`eyeLook`) per second. */
export interface Glide { x: number; y: number; vx: number; vy: number }

/** Scalar critically damped spring state (used for silky eyelid openness, focus lid, and blush). */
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
 * The eyes `dt` ms later, pulled toward `target` by a critically damped spring of `stiffness`
 * (rad/s): from rest they set off gently, speed up, then settle without overshooting; a new
 * target bends the motion instead of jumping.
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

/** Spring stiffness while the eyes follow the mouse (mostly there in about 0.3 s). */
const EYES_FOLLOW = 18;
/** Spring stiffness back to rest once the mouse leaves. */
const EYES_RETURN = 5.5;
/** Smooth eyelid opening when waking on hover (~0.26 s). */
const LID_OPEN = 14;
/** Gentle eyelid closing when drifting back to rest (~0.52 s). */
const LID_CLOSE = 7.5;
const BLINK_DURATION_MS = 160;

interface RenderedPose {
  x: number;
  y: number;
  openness: number;
  focusLid: number;
  blush: number;
  offline: boolean;
}

export interface BotAvatarProps {
  shape: AvatarShapeId;
  color: string;
  /** Points: 30 header pill, 42 list row, 40 shape picker, 64 pinned tile, 84 info panel, 120 create dialog. */
  size: number;
  /** Live posture (`resting` softly closes eyes until hovered, `working` scans downward calmly, `awake`/`attention` stay open). Defaults to `awake`. */
  mood?: AvatarMood;
  /** Stable identifier (e.g. bot id) to stagger working scan phases and natural blinks across siblings. */
  seed?: string;
  /** The background behind the avatar whose mouse the eyes follow; the avatar itself if left out. */
  hover?: AvatarHover;
}

/** A bot's shark avatar: a 3D jelly body + fin in the bot color, with silky state-aware 3D anime eyes (resting, working, attention, awake, offline). */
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
  const phaseOffset = () => seedPhase(props.seed);

  // Initialize cleanly at the bot's starting posture so first paint never jumps or stares.
  const initialPose = avatarMoodPose(untracked(currentMood), null, props.size, 0, untracked(phaseOffset));
  const pose = signal<RenderedPose>({
    x: initialPose.look.x,
    y: initialPose.look.y,
    openness: initialPose.openness,
    focusLid: initialPose.focusLid,
    blush: initialPose.blush,
    offline: initialPose.offline,
  });

  let eyes: Glide = { x: initialPose.look.x, y: initialPose.look.y, vx: 0, vy: 0 };
  let openSpring: Spring1D = { v: initialPose.openness, vel: 0 };
  let focusSpring: Spring1D = { v: initialPose.focusLid, vel: 0 };
  let blushSpring: Spring1D = { v: initialPose.blush, vel: 0 };
  let blinkMs: number | undefined;
  let blinkTimer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let last: number | undefined;

  const springSettled = (s: Spring1D, target: number) => Math.abs(target - s.v) < 1e-3 && Math.abs(s.vel) < 1e-2;
  const lookSettled = (g: Glide, target: Point) =>
    Math.hypot(target.x - g.x, target.y - g.y) < 1e-3 && Math.hypot(g.vx, g.vy) < 1e-2;

  const tick = (time: number) => {
    const at = untracked(mouse);
    const mood = untracked(currentMood);
    const target = avatarMoodPose(mood, at, props.size, time / 1000, untracked(phaseOffset));
    const dt = Math.min(64, last === undefined ? 16 : Math.max(0, time - last));

    eyes = glide(eyes, target.look, dt, at || mood === "working" ? EYES_FOLLOW : EYES_RETURN);
    openSpring = glide1D(openSpring, target.openness, dt, target.openness >= openSpring.v ? LID_OPEN : LID_CLOSE);
    focusSpring = glide1D(focusSpring, target.focusLid, dt, 12);
    blushSpring = glide1D(blushSpring, target.blush, dt, 8);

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
      springSettled(focusSpring, target.focusLid) &&
      springSettled(blushSpring, target.blush);

    if (allSettled) {
      eyes = { x: target.look.x, y: target.look.y, vx: 0, vy: 0 };
      openSpring = { v: target.openness, vel: 0 };
      focusSpring = { v: target.focusLid, vel: 0 };
      blushSpring = { v: target.blush, vel: 0 };
      frame = last = undefined;
    } else {
      last = time;
      frame = requestAnimationFrame(tick);
    }

    const effectiveOpen = Math.max(0, Math.min(1, openSpring.v * (1 - blinkFactor * 0.92)));
    pose.set({
      x: eyes.x,
      y: eyes.y,
      openness: effectiveOpen,
      focusLid: Math.max(0, Math.min(1, focusSpring.v)),
      blush: Math.max(0, Math.min(1, blushSpring.v)),
      offline: target.offline,
    });
  };

  // Schedule occasional gentle natural blinks only for open unhovered awake/attention bots (0 fps between blinks).
  effect(() => {
    clearTimeout(blinkTimer);
    blinkTimer = undefined;
    const mood = currentMood();
    const hovered = mouse() !== null;
    if (reduceMotion() || hovered || (mood !== "awake" && mood !== "attention")) return;
    const phase = phaseOffset();
    const nextDelay = () => 4800 + Math.round(((Math.sin(phase + Date.now() * 0.0003) * 0.5 + 0.5)) * 3200);
    const arm = () => {
      blinkTimer = setTimeout(() => {
        if (reduceMotion() || untracked(mouse) !== null) return;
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
      focusSpring = { v: target.focusLid, vel: 0 };
      blushSpring = { v: target.blush, vel: 0 };
      const prev = untracked(pose);
      if (
        prev.x !== target.look.x ||
        prev.y !== target.look.y ||
        prev.openness !== target.openness ||
        prev.focusLid !== target.focusLid ||
        prev.blush !== target.blush ||
        prev.offline !== target.offline
      ) {
        pose.set({
          x: target.look.x,
          y: target.look.y,
          openness: target.openness,
          focusLid: target.focusLid,
          blush: target.blush,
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
      springSettled(focusSpring, target.focusLid) &&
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
      <Canvas
        style={{ width: props.size, height: props.size }}
        draw={(cx, size) => {
          const shape = avatarShape(props.shape);
          const path = pathOf(shape.d);
          // One grid unit in points: shadows are not scaled by the transform.
          const unit = size.width / 48;
          const body = (dx = 0) => {
            cx.save();
            cx.translate(dx, 0);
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

          // Body at full size, nudged down so the fin's tip stays inside: it fills the canvas
          // (fin top 0.5, lowest edge 48 with hex's rounding stroke). The face shares its frame.
          cx.translate(0, 2.5);
          cx.fillStyle = cx.strokeStyle = props.color;
          body();

          // 3D jelly shading, painted only over the body (source-atop), lit from the top left.
          cx.save();
          cx.globalCompositeOperation = "source-atop";
          // Silhouettes are drawn off the canvas and only their blurred shadows land back, so they
          // follow the outline alone, not the seams of the overlapping subpaths.
          const FAR = 120;
          const silhouette = (color: string, blur: number, dx: number, dy: number) => {
            cx.shadowColor = color;
            cx.shadowBlur = blur * unit;
            cx.shadowOffsetX = (FAR + dx) * unit;
            cx.shadowOffsetY = dy * unit;
            cx.fillStyle = cx.strokeStyle = color;
            body(-FAR);
            cx.shadowColor = "transparent";
            cx.shadowBlur = cx.shadowOffsetX = cx.shadowOffsetY = 0;
          };
          // Rim light: the whole body near white, then the body color back over all of it but a
          // thin bright crescent along the top left edge.
          cx.fillStyle = "rgba(255,255,255,0.8)";
          cx.fillRect(-4, -4, 56, 56);
          silhouette(props.color, 2, 1.3, 1.6);
          // A translucent shell: lighter all round, the edges glowing...
          cx.fillStyle = "rgba(255,255,255,0.5)";
          cx.fillRect(-4, -4, 56, 56);
          // ...and a deeper, denser core filling it back from inside, a little toward the right.
          silhouette(deepen(props.color), 8, 0.6, 0.3);
          // Depth: the middle deeper still.
          let light = cx.createRadialGradient(25, 27, 0, 25, 27, 17);
          light.addColorStop(0, "rgba(20,8,50,0.2)");
          light.addColorStop(1, "rgba(20,8,50,0)");
          cx.fillStyle = light;
          cx.fillRect(-4, -4, 56, 56);
          // Key light: a soft sheen at the top left.
          light = cx.createRadialGradient(14, 13, 0, 14, 13, 13);
          light.addColorStop(0, "rgba(255,255,255,0.55)");
          light.addColorStop(0.45, "rgba(255,255,255,0.16)");
          light.addColorStop(1, "rgba(255,255,255,0)");
          cx.fillStyle = light;
          cx.fillRect(-4, -4, 56, 56);
          // Bounce light: the bottom edge glows a little through the jelly.
          light = cx.createLinearGradient(0, 36, 0, 46);
          light.addColorStop(0, "rgba(255,255,255,0)");
          light.addColorStop(1, "rgba(255,255,255,0.22)");
          cx.fillStyle = light;
          cx.fillRect(-4, -4, 56, 56);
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
          const isSmall = props.size <= 34;

          // Whisper-soft warm cheek blush while peacefully resting.
          if (p.blush > 0.02) {
            cx.fillStyle = `rgba(255,162,192,${(0.22 * p.blush).toFixed(3)})`;
            for (const side of [-1, 1]) {
              cx.beginPath();
              cx.ellipse(24 + side * 10.6, 28.8, 2.3, 1.35, 0, 0, Math.PI * 2);
              cx.fill();
            }
          }

          // Resting / offline / mid-blink closed eyes: smiling upward crescent (◠ ◠) while resting, flattening smoothly as they open.
          if (p.openness <= 0.24) {
            const curve = closedEyeCurve(props.size, p.openness, p.offline);
            const strokeEyes = (style: string, lineWidth: number) => {
              cx.strokeStyle = style;
              cx.lineWidth = lineWidth;
              for (const side of [-1, 1]) {
                const x = 24 + side * curve.gap;
                cx.beginPath();
                cx.moveTo(x - curve.halfWidth, curve.endpointY);
                cx.bezierCurveTo(
                  x - curve.controlOffsetX,
                  curve.controlY,
                  x + curve.controlOffsetX,
                  curve.controlY,
                  x + curve.halfWidth,
                  curve.endpointY,
                );
                cx.stroke();
              }
            };
            cx.save();
            cx.lineCap = "round";
            if (!p.offline) strokeEyes("rgba(255,255,255,0.28)", curve.glowWidth);
            strokeEyes(`rgba(255,255,255,${curve.alpha})`, curve.strokeWidth);
            cx.restore();
            return;
          }

          // Open / opening 3D anime vertical capsule eyes (with smooth iris fade-in and working focus lid).
          const palette = animeIrisPalette(props.color);
          const pair = capsuleEyeLayout(p.x, p.y, props.size, p.openness, p.focusLid);
          const irisAlpha = Math.max(0, Math.min(1, (p.openness - 0.24) / 0.48));

          cx.save();
          cx.translate(pair.centerX, pair.centerY);
          if (Math.abs(pair.tiltRad) > 1e-4) cx.rotate(pair.tiltRad);

          for (const e of pair.eyes) {
            const left = e.offsetX - e.w / 2;
            const top = -e.h / 2;
            const radius = Math.min(e.w / 2, e.h / 2);

            // Soft recessed socket shadow + pearl-white domed capsule sclera.
            cx.save();
            cx.shadowColor = "rgba(18,6,46,0.30)";
            cx.shadowBlur = 1.9 * unit;
            cx.shadowOffsetY = 0.7 * unit;
            const sclera = cx.createLinearGradient(e.offsetX, top, e.offsetX, top + e.h);
            sclera.addColorStop(0, "#FFFFFF");
            sclera.addColorStop(0.76, "#FFFFFF");
            sclera.addColorStop(1, "#ECE8FA");
            cx.fillStyle = sclera;
            cx.beginPath();
            cx.roundRect(left, top, e.w, e.h, radius);
            cx.fill();
            cx.restore();

            if (irisAlpha <= 0.02) continue;

            // Clip upper-lid shadow, anime iris, lower luminous crescent, and catchlights strictly inside the capsule.
            cx.save();
            cx.beginPath();
            cx.roundRect(left, top, e.w, e.h, radius);
            cx.clip();

            // Classic 3D anime upper-eyelid cool shadow band (gently deeper when focused in working state).
            const lidDepth = 0.34 + p.focusLid * 0.14;
            const lid = cx.createLinearGradient(0, top, 0, top + e.h * lidDepth);
            lid.addColorStop(0, palette.lidShadow);
            lid.addColorStop(1, "rgba(74,56,132,0)");
            cx.fillStyle = lid;
            cx.fillRect(left - 0.5, top - 0.5, e.w + 1, e.h * (lidDepth + 0.06));

            // 3D anime iris with deep obsidian-tinted top, luminous lower crescent arc, and dark pupil core.
            cx.save();
            cx.globalAlpha = irisAlpha;
            cx.beginPath();
            cx.ellipse(e.pupilOffsetX, e.pupilOffsetY, e.pupilRx, e.pupilRy, 0, 0, Math.PI * 2);
            const irisGrad = cx.createLinearGradient(0, e.pupilOffsetY - e.pupilRy, 0, e.pupilOffsetY + e.pupilRy);
            irisGrad.addColorStop(0, palette.top);
            irisGrad.addColorStop(0.58, palette.mid);
            irisGrad.addColorStop(1, palette.mid);
            cx.fillStyle = irisGrad;
            cx.fill();
            cx.clip();

            const cresY = e.pupilOffsetY + e.pupilRy * 0.62;
            const cres = cx.createRadialGradient(e.pupilOffsetX, cresY, 0, e.pupilOffsetX, cresY, e.pupilRy * 0.92);
            cres.addColorStop(0, palette.crescentCore);
            cres.addColorStop(0.46, palette.crescent);
            cres.addColorStop(1, "rgba(0,0,0,0)");
            cx.fillStyle = cres;
            cx.fillRect(e.pupilOffsetX - e.pupilRx - 0.5, e.pupilOffsetY - 0.2, e.pupilRx * 2 + 1, e.pupilRy + 1);

            cx.fillStyle = "rgba(10,5,28,0.72)";
            cx.beginPath();
            cx.ellipse(e.pupilOffsetX, e.pupilOffsetY - e.pupilRy * 0.06, e.pupilRx * 0.54, e.pupilRy * 0.48, 0, 0, Math.PI * 2);
            cx.fill();
            cx.restore();

            // Primary crisp tilted anime catchlight (upper-left) + optional micro secondary sparkle.
            cx.save();
            cx.globalAlpha = irisAlpha;
            const cl1X = e.pupilOffsetX - e.pupilRx * 0.32;
            const cl1Y = e.pupilOffsetY - e.pupilRy * 0.34;
            const cl1Rx = e.pupilRx * (isSmall ? 0.40 : 0.36);
            const cl1Ry = e.pupilRx * (isSmall ? 0.34 : 0.29);
            cx.fillStyle = "#FFFFFF";
            cx.beginPath();
            cx.ellipse(cl1X, cl1Y, cl1Rx, cl1Ry, -0.38, 0, Math.PI * 2);
            cx.fill();

            if (e.showSecondarySparkle) {
              cx.fillStyle = "rgba(246,242,255,0.88)";
              cx.beginPath();
              cx.arc(e.pupilOffsetX + e.pupilRx * 0.33, e.pupilOffsetY + e.pupilRy * 0.39, e.pupilRx * 0.155, 0, Math.PI * 2);
              cx.fill();
            }
            cx.restore();

            cx.restore();
          }
          cx.restore();
        }}
      />
    </View>
  );
}
