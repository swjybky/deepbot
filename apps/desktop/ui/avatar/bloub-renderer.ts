import type { CanvasProps } from "nsh";
import { BLOUB_COLOR_PALETTE } from "../../../../packages/agent/src/bloub-avatar";
import type { BloubExpressionId, BloubMaterialId, BloubShapeId, BloubViewId } from "../../../../packages/agent/src/protocol";
import { createEngine, expressionAt, EXPRESSIONS, type Expression, type Face, type Frame, type Point, type StateId } from "./bloub-core";
import { precomputedBloubShape } from "./bloub-profiles";

export type DrawContext = Parameters<CanvasProps["draw"]>[0];

/** Reference coordinate extent matching `@meowsora/bloub-core` (305 / 100). */
export const BLOUB_VIEW_EXTENT = 3.05;

const TAU = Math.PI * 2;
const BUILTIN_LIGHT_HEX = new Set(BLOUB_COLOR_PALETTE.map((c) => c.light.toLowerCase()));
const EXPRESSION_BY_ID = new Map<BloubExpressionId, Expression>(EXPRESSIONS.map((e) => [e.id, e]));

type Rgb = readonly [number, number, number];

function parseRgb(hex: string): Rgb {
  const clean = /^#[0-9a-f]{6}$/i.test(hex) ? hex : "#1e86fc";
  return [
    parseInt(clean.slice(1, 3), 16),
    parseInt(clean.slice(3, 5), 16),
    parseInt(clean.slice(5, 7), 16),
  ];
}

function formatHex(rgb: Rgb): string {
  return `#${rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
}

function mixRgb(a: Rgb, b: Rgb, ratio: number): Rgb {
  return [
    a[0] * (1 - ratio) + b[0] * ratio,
    a[1] * (1 - ratio) + b[1] * ratio,
    a[2] * (1 - ratio) + b[2] * ratio,
  ];
}

function relativeLuminance(rgb: Rgb): number {
  const linear = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

/**
 * Picks high-contrast Bloub eye color for any body hex.
 * Built-in Bloub light palette swatches always keep crisp pure-white eyes (except pure white),
 * while arbitrary legacy/custom hex colors switch to deep ink above relative luminance 0.58.
 */
export function bloubEyeColor(bodyHex: string): string {
  const lower = bodyHex.trim().toLowerCase();
  if (lower === "#ffffff") return "#181428";
  if (BUILTIN_LIGHT_HEX.has(lower)) return "#ffffff";
  const lum = relativeLuminance(parseRgb(bodyHex));
  return lum > 0.58 ? "#181428" : "#ffffff";
}

/** Resolves a Bloub resting Face from expression + view presets. */
export function bloubFaceFor(id: BloubExpressionId, view: BloubViewId = "auto"): Face {
  const base = EXPRESSION_BY_ID.get(id) ?? EXPRESSIONS[0]!;
  if (view === "auto") return base;
  // expressionAt applies view camera angle; size=96 keeps base eye geometry before engine opticalFace runs in sample().
  return expressionAt(base, view, 96);
}

/** Samples a single 0-fps static Bloub poster frame without creating a long-lived animation loop. */
export function sampleStaticBloubFrame(opts: {
  shape: BloubShapeId;
  expression: BloubExpressionId;
  view?: BloubViewId | undefined;
  state?: StateId | undefined;
  posterTime?: number | undefined;
  size: number;
}): Frame {
  const posterTime = opts.posterTime ?? 0;
  const engine = createEngine({
    state: opts.state ?? "idle",
    shape: precomputedBloubShape(opts.shape),
    face: bloubFaceFor(opts.expression, opts.view ?? "auto"),
    now: 0,
  });
  return engine.sample(posterTime, Math.max(12, opts.size));
}

function traceRadiiPath(cx: DrawContext, radii: readonly number[], scaleR: number, step: number) {
  const n = radii.length;
  cx.beginPath();
  for (let i = 0; i < n; i += step) {
    const a = (i / n) * TAU;
    const r = (radii[i] ?? 1) * scaleR;
    const x = Math.cos(a) * r;
    const y = Math.sin(a) * r;
    if (i === 0) cx.moveTo(x, y);
    else cx.lineTo(x, y);
  }
  cx.closePath();
}

function traceEyePath(cx: DrawContext, points: readonly Point[]) {
  const first = points[0];
  if (!first || points.length < 3) return;
  cx.beginPath();
  cx.moveTo(first.x, first.y);
  for (let i = 1; i < points.length; i++) {
    const pt = points[i]!;
    cx.lineTo(pt.x, pt.y);
  }
  cx.closePath();
}

function traceFourStar(cx: DrawContext, x: number, y: number, r: number) {
  cx.beginPath();
  cx.moveTo(x, y - r);
  cx.quadraticCurveTo(x + r * 0.16, y - r * 0.16, x + r, y);
  cx.quadraticCurveTo(x + r * 0.16, y + r * 0.16, x, y + r);
  cx.quadraticCurveTo(x - r * 0.16, y + r * 0.16, x - r, y);
  cx.quadraticCurveTo(x - r * 0.16, y - r * 0.16, x, y - r);
  cx.closePath();
}

export interface DrawBloubOptions {
  readonly size: number;
  readonly colorHex: string;
  readonly material: BloubMaterialId;
  readonly offline?: boolean | undefined;
  /** Seconds used only for subtle animated sticker sheen when actively animating. */
  readonly nowSec?: number | undefined;
}

/**
 * Renders a headless Bloub `Frame` onto an NSH 2D `<Canvas>` context.
 * Supports Phase 1 materials (`flat`, `sticker`, `matrix`; `plush` gracefully renders as `flat`)
 * consistently across GTK4, macOS, Windows, and Android with zero clipping and optical small-size care.
 */
export function drawBloubFrame2D(cx: DrawContext, frame: Frame, opts: DrawBloubOptions) {
  const size = Math.max(12, opts.size);
  const colorHex = /^#[0-9a-f]{6}$/i.test(opts.colorHex) ? opts.colorHex : "#1e86fc";
  const material = opts.material === "sticker" || opts.material === "matrix" ? opts.material : "flat";
  const nowSec = opts.nowSec ?? 0;
  const offline = opts.offline === true;

  // Keep sticker's outer paper border (1.075x) comfortably inside the canvas bounds without clipping.
  const extent = material === "sticker" ? BLOUB_VIEW_EXTENT * 1.04 : BLOUB_VIEW_EXTENT;
  const scale = size / extent;
  const step = size <= 44 ? 4 : size <= 96 ? 2 : 1;

  cx.save();
  cx.translate(size / 2, size / 2);

  const t = frame.transform;
  cx.translate(t.x * scale, t.y * scale);
  cx.rotate(t.roll);
  cx.scale(t.scaleX * scale, t.scaleY * scale);

  if (offline) {
    cx.globalAlpha = 0.62;
  }

  if (material === "sticker") {
    const paperScale = 1.07;

    // White die-cut sticker paper border + subtle drop shadow (skip blur on tiny <=24px icons).
    cx.save();
    if (size > 24) {
      cx.shadowColor = "rgba(28, 16, 60, 0.20)";
      cx.shadowBlur = Math.max(1.5, size * 0.04);
      cx.shadowOffsetY = Math.max(0.8, size * 0.02);
    }
    traceRadiiPath(cx, frame.body.radii, paperScale, step);
    cx.fillStyle = "#FFFFFF";
    cx.fill();
    cx.restore();

    traceRadiiPath(cx, frame.body.radii, paperScale, step);
    cx.strokeStyle = "rgba(180, 175, 200, 0.65)";
    cx.lineWidth = Math.max(0.015, 0.85 / scale);
    cx.stroke();

    // Iridescent sticker foil body clipped to the Bloub silhouette.
    cx.save();
    traceRadiiPath(cx, frame.body.radii, 1.0, step);
    cx.clip();

    const drift = Math.sin(nowSec * 1.1) * 0.3;
    const rgb = parseRgb(colorHex);
    const chroma = Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]);
    const grad = cx.createLinearGradient(-1.1 + drift, -1.1, 1.1 + drift, 1.1);
    if (chroma < 22) {
      grad.addColorStop(0, "#FFD1EA");
      grad.addColorStop(0.28, "#D4C6FF");
      grad.addColorStop(0.55, "#A7E6FF");
      grad.addColorStop(0.8, "#B5FFE9");
      grad.addColorStop(1, "#FFE7AD");
    } else {
      grad.addColorStop(0, formatHex(mixRgb(rgb, [255, 196, 232], 0.42)));
      grad.addColorStop(0.45, formatHex(mixRgb(rgb, [255, 255, 255], 0.14)));
      grad.addColorStop(0.75, formatHex(mixRgb(rgb, [160, 236, 255], 0.34)));
      grad.addColorStop(1, formatHex(mixRgb(rgb, [255, 234, 175], 0.36)));
    }
    cx.fillStyle = grad;
    cx.fillRect(-1.5, -1.5, 3, 3);

    // Diagonal foil gloss band.
    const sheenX = -0.65 + Math.sin(nowSec * 1.05) * 0.55;
    const sheen = cx.createLinearGradient(sheenX - 0.35, -1.2, sheenX + 0.35, 1.2);
    sheen.addColorStop(0, "rgba(255,255,255,0)");
    sheen.addColorStop(0.45, "rgba(255,255,255,0.40)");
    sheen.addColorStop(0.55, "rgba(255,255,255,0.50)");
    sheen.addColorStop(1, "rgba(255,255,255,0)");
    cx.fillStyle = sheen;
    cx.fillRect(-1.5, -1.5, 3, 3);

    // Deep print-ink eyes on holographic foil.
    cx.fillStyle = "#181428";
    for (const eye of frame.eyes) {
      traceEyePath(cx, eye.points);
      cx.fill();
    }

    // Mini four-point sticker stars (only on >= 36pt so small icons stay crisp).
    if (size >= 36) {
      const pulse = 1 + 0.06 * Math.sin(nowSec * 2.2);
      const stars: readonly (readonly [number, number, number])[] = [
        [-0.48, -0.44, 0.105 * pulse],
        [0.08, 0.56, 0.08 * pulse],
      ];
      for (const [sx, sy, sr] of stars) {
        traceFourStar(cx, sx, sy, sr);
        cx.fillStyle = "#FFFFFF";
        cx.fill();
        cx.strokeStyle = "#181428";
        cx.lineWidth = Math.max(0.015, 0.75 / scale);
        cx.stroke();
      }
    }

    if (offline) {
      cx.fillStyle = "rgba(236, 239, 246, 0.38)";
      cx.fillRect(-1.6, -1.6, 3.2, 3.2);
    }
    cx.restore();

    // Crisp print-ink contour.
    traceRadiiPath(cx, frame.body.radii, 1.0, step);
    cx.strokeStyle = "#1E1A2E";
    cx.lineWidth = Math.max(0.024, 0.95 / scale);
    cx.stroke();

    // Subtle peeled corner at bottom-right (>= 40pt).
    if (size >= 40) {
      cx.save();
      traceRadiiPath(cx, frame.body.radii, paperScale, step);
      cx.clip();
      cx.beginPath();
      cx.moveTo(0.46, 1.06);
      cx.lineTo(1.06, 0.46);
      cx.lineTo(1.14, 1.14);
      cx.closePath();
      cx.fillStyle = "rgba(24, 18, 44, 0.12)";
      cx.fill();

      const peelGrad = cx.createLinearGradient(0.48, 0.48, 0.96, 0.96);
      peelGrad.addColorStop(0, "#FFFFFF");
      peelGrad.addColorStop(0.55, "#ECE7FB");
      peelGrad.addColorStop(1, "#C9C0E8");
      cx.beginPath();
      cx.moveTo(0.48, 0.95);
      cx.quadraticCurveTo(0.56, 0.60, 0.95, 0.48);
      cx.quadraticCurveTo(0.76, 0.80, 0.48, 0.95);
      cx.closePath();
      cx.fillStyle = peelGrad;
      cx.fill();
      cx.strokeStyle = "rgba(130, 120, 165, 0.55)";
      cx.lineWidth = Math.max(0.014, 0.65 / scale);
      cx.stroke();
      cx.restore();
    }
  } else if (material === "matrix") {
    const rgb = parseRgb(colorHex);
    const isAchromatic = Math.max(rgb[0], rgb[1], rgb[2]) - Math.min(rgb[0], rgb[1], rgb[2]) < 20;
    const ledColor = isAchromatic ? "#4FF2DA" : formatHex(mixRgb(rgb, [255, 255, 255], 0.28));
    const ledGlow = isAchromatic
      ? "rgba(79, 242, 218, 0.55)"
      : `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.55)`;

    // Machined metallic outer bezel.
    cx.save();
    if (size > 24) {
      cx.shadowColor = "rgba(0, 0, 0, 0.22)";
      cx.shadowBlur = Math.max(1.5, size * 0.036);
      cx.shadowOffsetY = Math.max(0.8, size * 0.018);
    }
    traceRadiiPath(cx, frame.body.radii, 1.04, step);
    const rimGrad = cx.createLinearGradient(-1, -1, 1, 1);
    rimGrad.addColorStop(0, "#767B8C");
    rimGrad.addColorStop(0.45, "#2C303D");
    rimGrad.addColorStop(1, "#585E70");
    cx.fillStyle = rimGrad;
    cx.fill();
    cx.restore();

    // Inner dark graphite LED screen.
    cx.save();
    traceRadiiPath(cx, frame.body.radii, 0.96, step);
    cx.clip();

    const bgGrad = cx.createLinearGradient(-1, -1, 1, 1);
    bgGrad.addColorStop(0, "#191E28");
    bgGrad.addColorStop(0.5, "#0D1017");
    bgGrad.addColorStop(1, "#141822");
    cx.fillStyle = bgGrad;
    cx.fillRect(-1.5, -1.5, 3, 3);

    const pitch = size >= 90 ? 0.088 : size >= 44 ? 0.12 : 0.15;
    if (size >= 34) {
      const dotR = pitch * 0.27;
      cx.fillStyle = "rgba(255, 255, 255, 0.065)";
      for (let gx = -1.05; gx <= 1.05; gx += pitch) {
        for (let gy = -1.05; gy <= 1.05; gy += pitch) {
          cx.beginPath();
          cx.arc(gx, gy, dotR, 0, TAU);
          cx.fill();
        }
      }
    }

    // Solid glowing LED eyes on tiny icons (< 34pt), dotted LED diodes on medium/large icons.
    if (size < 34) {
      cx.fillStyle = ledColor;
      for (const eye of frame.eyes) {
        traceEyePath(cx, eye.points);
        cx.fill();
      }
    } else {
      cx.save();
      cx.shadowColor = ledGlow;
      cx.shadowBlur = Math.max(2.5, size * 0.055);
      cx.fillStyle = ledGlow;
      for (const eye of frame.eyes) {
        traceEyePath(cx, eye.points);
        cx.fill();
      }
      cx.restore();

      cx.save();
      cx.beginPath();
      for (const eye of frame.eyes) {
        const pts = eye.points;
        const first = pts[0];
        if (!first || pts.length < 3) continue;
        cx.moveTo(first.x, first.y);
        for (let i = 1; i < pts.length; i++) {
          const pt = pts[i]!;
          cx.lineTo(pt.x, pt.y);
        }
        cx.closePath();
      }
      cx.clip();
      cx.fillStyle = ledColor;
      for (let gx = -1.0; gx <= 1.0; gx += pitch) {
        for (let gy = -1.0; gy <= 1.0; gy += pitch) {
          cx.beginPath();
          cx.arc(gx, gy, pitch * 0.34, 0, TAU);
          cx.fill();
        }
      }
      cx.restore();
    }

    // Subtle glass diagonal reflection.
    const refl = cx.createLinearGradient(-1.1, -1.1, 0.4, 0.4);
    refl.addColorStop(0, "rgba(255,255,255,0.15)");
    refl.addColorStop(0.45, "rgba(255,255,255,0.03)");
    refl.addColorStop(1, "rgba(255,255,255,0)");
    cx.fillStyle = refl;
    cx.fillRect(-1.5, -1.5, 3, 3);

    if (offline) {
      cx.fillStyle = "rgba(218, 224, 236, 0.32)";
      cx.fillRect(-1.6, -1.6, 3.2, 3.2);
    }
    cx.restore();
  } else {
    // Flat material — 100% faithful to Bloub flat silhouette + projected eyes.
    traceRadiiPath(cx, frame.body.radii, 1.0, step);
    cx.fillStyle = colorHex;
    cx.fill();

    if (offline) {
      cx.save();
      traceRadiiPath(cx, frame.body.radii, 1.0, step);
      cx.clip();
      cx.fillStyle = "rgba(232, 236, 244, 0.40)";
      cx.fillRect(-1.6, -1.6, 3.2, 3.2);
      cx.restore();
    }

    cx.fillStyle = bloubEyeColor(colorHex);
    for (const eye of frame.eyes) {
      traceEyePath(cx, eye.points);
      cx.fill();
    }
  }

  cx.restore();
}
