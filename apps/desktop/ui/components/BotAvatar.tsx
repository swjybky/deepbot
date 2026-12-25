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

/** Default resting gaze when unhovered: playful diagonal up-right look so rows of avatars never stare straight at the user. */
export const REST_LOOK: Point = { x: 0.62, y: -0.46 };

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

/** Computes left/right vertical capsule eyes (keeping the signature pill silhouette) with parallax 3D anime pupils and spherical gaze tilt. */
export function capsuleEyeLayout(lookX: number, lookY: number, size: number): CapsuleEyePair {
  const isSmall = size <= 34;
  const baseW = isSmall ? 5.8 : 5.4;
  const baseH = isSmall ? 9.4 : 9.2;
  const gap = (isSmall ? 6.55 : 6.35) * (1 - 0.16 * Math.abs(lookX));
  const centerX = 24 + lookX * 3.8;
  const centerY = 23.8 + lookY * 3.0;
  const h = baseH * (1 - 0.14 * Math.abs(lookY));
  const tiltRad = Math.max(-0.24, Math.min(0.24, lookX * lookY * 0.75));
  const showSecondarySparkle = size >= 44;

  const makeSide = (side: -1 | 1): CapsuleEyeGeometry => {
    const offsetX = side * gap;
    const w = baseW * (1 - 0.24 * Math.max(0, side * lookX));
    return {
      offsetX,
      w,
      h,
      pupilOffsetX: offsetX + lookX * (w * 0.24),
      pupilOffsetY: lookY * (h * 0.19),
      pupilRx: w * 0.37,
      pupilRy: h * 0.31,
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
/** Spring stiffness back to the middle once the mouse leaves (mostly there in about 1 s). */
const EYES_RETURN = 5;

export interface BotAvatarProps {
  shape: AvatarShapeId;
  color: string;
  /** Points: 30 header pill, 42 list row, 40 shape picker, 64 pinned tile, 84 info panel, 120 create dialog. */
  size: number;
  /** The background behind the avatar whose mouse the eyes follow; the avatar itself if left out. */
  hover?: AvatarHover;
}

/** A bot's shark avatar: a 3D jelly body + fin in the bot color, two vertical capsule eyes with 3D anime pupils that follow the mouse over its background. */
export function BotAvatar(props: BotAvatarProps) {
  // Only the avatar whose area has the mouse follows it; the others look straight ahead.
  const own = avatarHover();
  const area = props.hover ?? own;
  // Where the avatar is in the root view, measured as the mouse comes into the area.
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
  // Where the eyes are drawn: they start at the relaxed up-right rest gaze and glide toward where
  // they should look, never jump, both as the mouse moves in and back to rest once it leaves.
  const look = signal<Point>(REST_LOOK);
  let eyes: Glide = { x: REST_LOOK.x, y: REST_LOOK.y, vx: 0, vy: 0 };
  let frame: number | undefined;
  let last: number | undefined;
  const tick = (time: number) => {
    const at = untracked(mouse);
    const target = eyeLook(at, props.size);
    const dt = Math.min(64, last === undefined ? 16 : time - last);
    eyes = glide(eyes, target, dt, at ? EYES_FOLLOW : EYES_RETURN);
    const settled = Math.hypot(target.x - eyes.x, target.y - eyes.y) < 1e-3 && Math.hypot(eyes.vx, eyes.vy) < 1e-2;
    if (settled) {
      eyes = { ...target, vx: 0, vy: 0 };
      frame = last = undefined;
    } else {
      last = time;
      frame = requestAnimationFrame(tick);
    }
    look.set({ x: eyes.x, y: eyes.y });
  };
  effect(() => {
    const target = eyeLook(mouse(), props.size);
    const alreadyAtTarget =
      Math.hypot(target.x - eyes.x, target.y - eyes.y) < 1e-3 &&
      Math.hypot(eyes.vx, eyes.vy) < 1e-2;
    if (reduceMotion()) {
      cancelAnimationFrame(frame);
      frame = last = undefined;
      eyes = { ...target, vx: 0, vy: 0 };
      const prev = untracked(look);
      if (prev.x !== target.x || prev.y !== target.y) look.set(target);
      return;
    }
    if (alreadyAtTarget) return;
    frame ??= requestAnimationFrame(tick);
  });
  cleanup(() => cancelAnimationFrame(frame));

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
          // Face: two vertical capsule eyes (keeping the signature pill silhouette) with 3D anime pupils,
          // painted on a separate layer so 60fps hover tracking never repaints the static jelly shading underneath.
          const { x: lookX, y: lookY } = look();
          const palette = animeIrisPalette(props.color);
          const pair = capsuleEyeLayout(lookX, lookY, props.size);
          const isSmall = props.size <= 34;

          cx.save();
          cx.translate(pair.centerX, pair.centerY);
          if (Math.abs(pair.tiltRad) > 1e-4) cx.rotate(pair.tiltRad);

          for (const e of pair.eyes) {
            const left = e.offsetX - e.w / 2;
            const top = -e.h / 2;
            const radius = e.w / 2;

            // Soft recessed socket shadow + pearl-white domed capsule sclera.
            cx.save();
            cx.shadowColor = "rgba(18,6,46,0.32)";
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

            // Clip upper-lid shadow, anime iris, lower luminous crescent, and catchlights strictly inside the capsule.
            cx.save();
            cx.beginPath();
            cx.roundRect(left, top, e.w, e.h, radius);
            cx.clip();

            // Classic 3D anime upper-eyelid cool shadow band along top ~30% of the white capsule.
            const lid = cx.createLinearGradient(0, top, 0, top + e.h * 0.34);
            lid.addColorStop(0, palette.lidShadow);
            lid.addColorStop(1, "rgba(74,56,132,0)");
            cx.fillStyle = lid;
            cx.fillRect(left - 0.5, top - 0.5, e.w + 1, e.h * 0.38);

            // 3D anime iris with deep obsidian-tinted top, luminous lower crescent arc, and dark pupil core.
            cx.save();
            cx.beginPath();
            cx.ellipse(e.pupilOffsetX, e.pupilOffsetY, e.pupilRx, e.pupilRy, 0, 0, Math.PI * 2);
            const irisGrad = cx.createLinearGradient(0, e.pupilOffsetY - e.pupilRy, 0, e.pupilOffsetY + e.pupilRy);
            irisGrad.addColorStop(0, palette.top);
            irisGrad.addColorStop(0.58, palette.mid);
            irisGrad.addColorStop(1, palette.mid);
            cx.fillStyle = irisGrad;
            cx.fill();
            cx.clip();

            // Luminous anime lower crescent glow hugging the bottom curve of the iris.
            const cresY = e.pupilOffsetY + e.pupilRy * 0.62;
            const cres = cx.createRadialGradient(e.pupilOffsetX, cresY, 0, e.pupilOffsetX, cresY, e.pupilRy * 0.92);
            cres.addColorStop(0, palette.crescentCore);
            cres.addColorStop(0.46, palette.crescent);
            cres.addColorStop(1, "rgba(0,0,0,0)");
            cx.fillStyle = cres;
            cx.fillRect(e.pupilOffsetX - e.pupilRx - 0.5, e.pupilOffsetY - 0.2, e.pupilRx * 2 + 1, e.pupilRy + 1);

            // Deep inner pupil core for layered 3D anime glass depth.
            cx.fillStyle = "rgba(10,5,28,0.72)";
            cx.beginPath();
            cx.ellipse(e.pupilOffsetX, e.pupilOffsetY - e.pupilRy * 0.06, e.pupilRx * 0.54, e.pupilRy * 0.48, 0, 0, Math.PI * 2);
            cx.fill();
            cx.restore();

            // Primary crisp tilted anime catchlight (upper-left).
            const cl1X = e.pupilOffsetX - e.pupilRx * 0.32;
            const cl1Y = e.pupilOffsetY - e.pupilRy * 0.34;
            const cl1Rx = e.pupilRx * (isSmall ? 0.40 : 0.36);
            const cl1Ry = e.pupilRx * (isSmall ? 0.34 : 0.29);
            cx.fillStyle = "#FFFFFF";
            cx.beginPath();
            cx.ellipse(cl1X, cl1Y, cl1Rx, cl1Ry, -0.38, 0, Math.PI * 2);
            cx.fill();

            // Delicate lower-right secondary jewel sparkle at medium and large sizes.
            if (e.showSecondarySparkle) {
              cx.fillStyle = "rgba(246,242,255,0.88)";
              cx.beginPath();
              cx.arc(e.pupilOffsetX + e.pupilRx * 0.33, e.pupilOffsetY + e.pupilRy * 0.39, e.pupilRx * 0.155, 0, Math.PI * 2);
              cx.fill();
            }

            cx.restore();
          }
          cx.restore();
        }}
      />
    </View>
  );
}
