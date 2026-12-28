// Bot avatars: Bloub headless silhouettes, expressions, materials, and shared theme accent derivation.
// Legacy `avatarShapes` & `avatarStyles` remain exported for Phase 1 editor compatibility and Rust desktop pet (Phase 3).
import type {
  BloubExpressionId,
  BloubMaterialId,
  BloubPhase1MaterialId,
  BloubShapeId,
  BloubViewId,
} from "../../../../packages/agent/src/protocol";
import {
  BLOUB_COLOR_PALETTE,
  DEFAULT_BLOUB_COLOR,
  DEFAULT_BLOUB_EXPRESSION,
  DEFAULT_BLOUB_MATERIAL,
  DEFAULT_BLOUB_SHAPE,
  DEFAULT_BLOUB_VIEW,
  bloubFromSeed,
  normalizeUserBloubAvatar,
  randomBloubAvatar,
  resolveBloubShape,
  resolveBotBloub,
  resolveUserBloub,
  type BloubAvatarPreset,
  type UserBloubAvatar,
} from "../../../../packages/agent/src/bloub-avatar";

export {
  BLOUB_COLOR_PALETTE,
  DEFAULT_BLOUB_COLOR,
  DEFAULT_BLOUB_EXPRESSION,
  DEFAULT_BLOUB_MATERIAL,
  DEFAULT_BLOUB_SHAPE,
  DEFAULT_BLOUB_VIEW,
  bloubFromSeed,
  normalizeUserBloubAvatar,
  randomBloubAvatar,
  resolveBloubShape,
  resolveBotBloub,
  resolveUserBloub,
};
export type {
  BloubAvatarPreset,
  BloubExpressionId,
  BloubMaterialId,
  BloubPhase1MaterialId,
  BloubShapeId,
  BloubViewId,
  UserBloubAvatar,
};

export interface BloubShapeOption {
  readonly id: BloubShapeId;
  readonly label: string;
}

export const bloubShapes: readonly [BloubShapeOption, ...BloubShapeOption[]] = [
  { id: "circle", label: "圆团" },
  { id: "triangle", label: "三角" },
  { id: "diamond", label: "菱钻" },
  { id: "squircle", label: "方圆" },
  { id: "capsule", label: "胶囊" },
  { id: "hexagon", label: "六角" },
  { id: "pebble", label: "鹅卵" },
  { id: "cloud", label: "云朵" },
  { id: "droplet", label: "水滴" },
  { id: "ghost", label: "幽灵" },
  { id: "spark", label: "星芒" },
  { id: "pentagon", label: "五角" },
  { id: "octopus", label: "章鱼" },
  { id: "flower", label: "花朵" },
];

export interface BloubExpressionOption {
  readonly id: BloubExpressionId;
  readonly label: string;
}

export const bloubExpressions: readonly [BloubExpressionOption, ...BloubExpressionOption[]] = [
  { id: "natural", label: "自然" },
  { id: "focus", label: "专注" },
  { id: "curious", label: "好奇" },
  { id: "unsure", label: "疑惑" },
  { id: "smile", label: "微笑" },
  { id: "surprise", label: "惊讶" },
  { id: "concern", label: "关切" },
  { id: "firm", label: "坚定" },
  { id: "drowsy", label: "困倦" },
];

export interface BloubMaterialOption {
  readonly id: BloubPhase1MaterialId;
  readonly label: string;
  readonly subtitle: string;
}

export const bloubMaterials: readonly [BloubMaterialOption, ...BloubMaterialOption[]] = [
  { id: "flat", label: "扁平", subtitle: "极简纯色" },
  { id: "sticker", label: "贴纸", subtitle: "镭射贴纸" },
  { id: "matrix", label: "点阵", subtitle: "LED 点阵" },
];

/** Official Bloub 11-color swatch list used across desktop and mobile avatar pickers. */
export const bloubColors: readonly BotColor[] = BLOUB_COLOR_PALETTE.map((entry) => ({
  id: entry.id,
  label: entry.label,
  hex: entry.light,
}));

export type AvatarStyleId = "dot" | "minimal" | "blush" | "spark" | "visor" | "pixel";

export interface AvatarStyle {
  id: AvatarStyleId;
  label: string;
  group: "no-eye" | "robot";
  description: string;
}

export const avatarStyles: readonly [AvatarStyle, ...AvatarStyle[]] = [
  { id: "dot", label: "光点豆豆", group: "robot", description: "极简 2D 白色光点豆豆眼" },
  { id: "minimal", label: "纯色极简", group: "no-eye", description: "无眼睛纯色轻质感剪影" },
  { id: "blush", label: "腮红萌团", group: "no-eye", description: "无眼睛暖萌腮红与浅笑" },
  { id: "spark", label: "星徽极简", group: "no-eye", description: "无眼睛极简星光徽章" },
  { id: "visor", label: "萌系屏幕", group: "robot", description: "2D 机器人柔光面罩光点" },
  { id: "pixel", label: "像素小机", group: "robot", description: "2D 复古像素光点表情" },
];

export const DEFAULT_AVATAR_STYLE: AvatarStyleId = "dot";

export const avatarStyleOf = (id?: string | null): AvatarStyleId =>
  avatarStyles.find((s) => s.id === id)?.id ?? DEFAULT_AVATAR_STYLE;

export type LegacyAvatarShapeId =
  | "jelly"
  | "circle"
  | "torpedo"
  | "squircle"
  | "block"
  | "cloud"
  | "flower"
  | "drop"
  | "bean"
  | "hex"
  | "pill"
  | "pentagon"
  | "wave";

export type AvatarShapeId = BloubShapeId | LegacyAvatarShapeId;

export interface AvatarShape {
  id: AvatarShapeId;
  label: string;
  /** Body path on a 48×48 grid, fin included. */
  d: string;
  /** Body path without the fin: what the rounding stroke goes around. */
  body: string;
  /** Stroke width that rounds the body's sharp corners (hex, pentagon), not the fin's; 0 for none. */
  strokeWidth: number;
  /** Rotation in degrees around the center. */
  rotate: number;
}

const FIN = " M18.5 12 C20 3 24.5 -1.5 29.5 -2 C28 2 27.8 7 29 12 Z";

const shape = (id: AvatarShapeId, label: string, d: string, strokeWidth = 0, rotate = 0, fin = FIN): AvatarShape => ({
  id,
  label,
  d: d + fin,
  body: d,
  strokeWidth,
  rotate,
});

export const avatarShapes: readonly [AvatarShape, ...AvatarShape[]] = [
  // A soft rounded square, wider than tall (41 × 35.5), with a larger fin leaning right.
  shape(
    "jelly",
    "果冻",
    "M18.5 9.5h11C39.5 9.5 44.5 14.5 44.5 24.5v5.5C44.5 40 39.5 45 29.5 45h-11C8.5 45 3.5 40 3.5 30v-5.5C3.5 14.5 8.5 9.5 18.5 9.5z",
    0,
    0,
    " M17 13 C19.5 5.5 24.5 0.5 30.5 -0.5 C32.1 -0.7 32 0.6 31.6 1.6 C30.6 5 30.9 9 33 13 Z",
  ),
  shape("circle", "圆鲨", "M24 4a20 20 0 1 1 0 40a20 20 0 1 1 0-40z"),
  shape("torpedo", "鱼雷", "M5 26 C5 15 17 9 30 11 C39 12.5 45 19 45 26 C45 34 37 40 26 40 C13 40 5 36 5 26Z"),
  shape("squircle", "方鲨", "M15 7h18a8 8 0 0 1 8 8v18a8 8 0 0 1-8 8H15a8 8 0 0 1-8-8V15a8 8 0 0 1 8-8z", 0, -8),
  shape("block", "礁石", "M11 10h26a7 7 0 0 1 7 7v15a9 9 0 0 1-9 9H13a9 9 0 0 1-9-9V17a7 7 0 0 1 7-7z"),
  shape(
    "cloud",
    "浪花",
    "M16 15a11 11 0 1 1 0 22a11 11 0 1 1 0-22z M32 15a11 11 0 1 1 0 22a11 11 0 1 1 0-22z M24 5a12 12 0 1 1 0 24a12 12 0 1 1 0-24z M16 26h16v11H16z",
  ),
  shape(
    "flower",
    "珊瑚",
    "M24 3a10 10 0 1 1 0 20a10 10 0 1 1 0-20z M35 14a10 10 0 1 1 0 20a10 10 0 1 1 0-20z M24 25a10 10 0 1 1 0 20a10 10 0 1 1 0-20z M13 14a10 10 0 1 1 0 20a10 10 0 1 1 0-20z M24 13a11 11 0 1 1 0 22a11 11 0 1 1 0-22z",
  ),
  shape("drop", "水滴", "M24 4 C30 12 40 20 40 29 A16 15 0 0 1 8 29 C8 20 18 12 24 4Z"),
  shape("bean", "鲸豆", "M7 22 C7 11 17 6 28 8 C40 10 45 19 42 29 C39 39 29 43 19 41 C10 39 7 31 7 22Z"),
  shape("hex", "六角", "M24 5 L40.5 14.5 V33.5 L24 43 L7.5 33.5 V14.5 Z", 5),
  shape("pill", "胶囊", "M15 11h18a13 13 0 0 1 0 26H15a13 13 0 0 1 0-26z", 0, -6),
  shape("pentagon", "贝壳", "M24 6 L42 19 L35 41 H13 L6 19 Z", 5),
  shape("wave", "深潜", "M6 20 C6 13 12 9 20 10 C27 11 30 14 36 13 C41 12.5 44 16 43 23 C42 34 34 41 24 41 C13 41 6 32 6 20Z"),
];

export const avatarShape = (id: AvatarShapeId): AvatarShape =>
  avatarShapes.find((s) => s.id === id) ?? avatarShapes[0];

export interface BotColor {
  id: string;
  label: string;
  hex: string;
}

/** The bot palette. A bot's color is also the app's accent color while that bot is open. */
export const botColors = [
  { id: "black", label: "黑色", hex: "#141414" },
  { id: "brown", label: "棕色", hex: "#A0673A" },
  { id: "red", label: "红色", hex: "#F0283C" },
  { id: "orange", label: "橙色", hex: "#F26A1B" },
  { id: "amber", label: "琥珀", hex: "#F5A00E" },
  { id: "green", label: "绿色", hex: "#1DB863" },
  { id: "teal", label: "青色", hex: "#14B3A0" },
  { id: "blue", label: "蓝色", hex: "#2183F2" },
  { id: "purple", label: "紫色", hex: "#8B5CF6" },
  { id: "pink", label: "粉色", hex: "#EC3C8E" },
  { id: "gray", label: "灰色", hex: "#9A9A9A" },
] as const satisfies readonly BotColor[];

type Rgb = readonly [number, number, number];

function parseRgb(hex: string): Rgb {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function formatHex(rgb: Rgb): string {
  return `#${rgb.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
}

function relativeLuminance(rgb: Rgb): number {
  const linear = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function mixRgb(a: Rgb, b: Rgb, ratio: number): Rgb {
  return [
    a[0] * (1 - ratio) + b[0] * ratio,
    a[1] * (1 - ratio) + b[1] * ratio,
    a[2] * (1 - ratio) + b[2] * ratio,
  ];
}

const WHITE: Rgb = [255, 255, 255];
const ACHROMATIC_SURFACE: Rgb = [248, 248, 247];

/**
 * A bot's color as a fill under white text (the user's bubbles, the send button, a chosen letter): a little darker,
 * and dark enough for white text (contrast 4.5), keeping the hue. Lines and dots use the color as it is.
 */
export function botFill(hex: string): string {
  const rgb = parseRgb(hex);
  const scaled = (s: number): Rgb => [rgb[0] * s, rgb[1] * s, rgb[2] * s];
  let scale = 0.85;
  while (scale > 0.3 && 1.05 / (relativeLuminance(scaled(scale)) + 0.05) < 4.5) scale -= 0.05;
  return formatHex(scaled(scale));
}

export interface BotAccentTone {
  /** Soft light background for a highlighted notification header band. */
  surface: string;
  /** Solid accent color for the leading vertical bar. */
  bar: string;
  /** High-contrast foreground color for the header icon and title (WCAG AA on surface). */
  ink: string;
  /** Subtle accent-tinted border framing the bubble. */
  border: string;
  /** Hairline separator between the notification header band and message body. */
  divider: string;
}

export interface AvatarBodyPalette {
  top: string;
  mid: string;
  bottom: string;
  rim: string;
  cheeks: string;
  visorBg: string;
  visorBorder: string;
}

const bodyPalettes = new Map<string, AvatarBodyPalette>();

/** Derives crisp, friendly 2D flat/light-texture shading tokens from any bot hex color. */
export function avatarBodyPalette(hex: string): AvatarBodyPalette {
  const hit = bodyPalettes.get(hex);
  if (hit) return hit;
  const rawHex = /^#[0-9a-f]{6}$/i.test(hex) ? hex : "#8B5CF6";
  const raw = parseRgb(rawHex);
  const [r, g, b] = raw;
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const lum = relativeLuminance(raw);
  const isDarkNeutral = chroma < 20 && lum < 0.06;
  const isWarmPinkRed = r > 195 && r - b > 40 && g < 140;

  const top = isDarkNeutral ? "#353947" : formatHex(mixRgb(raw, WHITE, 0.16));
  const mid = isDarkNeutral ? "#232632" : rawHex;
  const bottom = isDarkNeutral ? "#171923" : formatHex(mixRgb(raw, [22, 24, 38], 0.11));
  const cheeks = isWarmPinkRed ? "rgba(255,236,216,0.58)" : "rgba(255,194,218,0.62)";
  const visorBg = isDarkNeutral ? "rgba(52,58,78,0.92)" : "rgba(26,30,44,0.82)";
  const visorBorder = isDarkNeutral ? "rgba(255,255,255,0.22)" : "rgba(255,255,255,0.16)";

  const out: AvatarBodyPalette = {
    top,
    mid,
    bottom,
    rim: "rgba(255,255,255,0.28)",
    cheeks,
    visorBg,
    visorBorder,
  };
  bodyPalettes.set(hex, out);
  return out;
}

/**
 * Derived surface/ink/border tokens for a work-linked notification bubble in the open bot's color.
 * Chromatic colors receive a soft pastel wash; achromatic colors (black/gray) lift off bg-muted cleanly.
 */
export function botAccentTone(hex: string): BotAccentTone {
  const raw = parseRgb(hex);
  const chroma = Math.max(...raw) - Math.min(...raw);
  const achromatic = chroma < 20;
  const surface = achromatic ? ACHROMATIC_SURFACE : mixRgb(WHITE, raw, 0.12);
  let scale = 0.85;
  while (scale > 0.2 && contrastRatio([raw[0] * scale, raw[1] * scale, raw[2] * scale], surface) < 5.2) scale -= 0.04;
  const ink: Rgb = [Math.round(raw[0] * scale), Math.round(raw[1] * scale), Math.round(raw[2] * scale)];
  const bar = achromatic && relativeLuminance(raw) > 0.2 ? ink : raw;
  const borderBase = achromatic ? ink : mixRgb(raw, ink, 0.25);
  return {
    surface: formatHex(surface),
    bar: formatHex(bar),
    ink: formatHex(ink),
    border: formatHex(mixRgb(WHITE, borderBase, achromatic ? 0.24 : 0.34)),
    divider: formatHex(mixRgb(WHITE, borderBase, achromatic ? 0.16 : 0.24)),
  };
}
