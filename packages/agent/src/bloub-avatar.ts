import {
  BLOUB_EXPRESSIONS,
  BLOUB_MATERIALS,
  BLOUB_PHASE1_MATERIALS,
  BLOUB_SHAPES,
  BLOUB_VIEWS,
  type BloubExpressionId,
  type BloubMaterialId,
  type BloubPhase1MaterialId,
  type BloubShapeId,
  type BloubViewId,
} from "./protocol.ts";

export interface BloubColorEntry {
  readonly id:
    | "ink"
    | "brown"
    | "red"
    | "orange"
    | "amber"
    | "green"
    | "turquoise"
    | "blue"
    | "purple"
    | "pink"
    | "gray";
  readonly label: string;
  readonly light: string;
  readonly dark: string;
}

/** Official Bloub 11-color dual-theme swatch palette. */
export const BLOUB_COLOR_PALETTE: readonly [BloubColorEntry, ...BloubColorEntry[]] = [
  { id: "ink", label: "墨黑", light: "#000000", dark: "#ffffff" },
  { id: "brown", label: "焦糖棕", light: "#a16c39", dark: "#a36e3a" },
  { id: "red", label: "珊瑚红", light: "#fb2c3f", dark: "#fe3342" },
  { id: "orange", label: "橘橙", light: "#fe6a10", dark: "#fd690d" },
  { id: "amber", label: "琥珀黄", light: "#f69312", dark: "#f79411" },
  { id: "green", label: "翡翠绿", light: "#13c16f", dark: "#13c16f" },
  { id: "turquoise", label: "松石青", light: "#15b8a3", dark: "#15baa6" },
  { id: "blue", label: "晴空蓝", light: "#1e86fc", dark: "#1f87fc" },
  { id: "purple", label: "星云紫", light: "#905afa", dark: "#935efd" },
  { id: "pink", label: "莓果粉", light: "#f93498", dark: "#fd369b" },
  { id: "gray", label: "石墨灰", light: "#959595", dark: "#777777" },
];

export const DEFAULT_BLOUB_SHAPE: BloubShapeId = "cloud";
export const DEFAULT_BLOUB_COLOR = "#1e86fc";
export const DEFAULT_BLOUB_EXPRESSION: BloubExpressionId = "natural";
export const DEFAULT_BLOUB_MATERIAL: BloubPhase1MaterialId = "flat";
export const DEFAULT_BLOUB_VIEW: BloubViewId = "auto";

/** Idempotent mapping from DeepBot's legacy 13 shark/2D shapes to Bloub's 14 shapes. */
export const LEGACY_SHAPE_TO_BLOUB: Readonly<Record<string, BloubShapeId>> = {
  circle: "circle",
  squircle: "squircle",
  cloud: "cloud",
  flower: "flower",
  drop: "droplet",
  hex: "hexagon",
  pill: "capsule",
  pentagon: "pentagon",
  jelly: "octopus",
  torpedo: "diamond",
  block: "squircle",
  bean: "pebble",
  wave: "ghost",
};

/** Idempotent mapping from DeepBot's legacy 6 2D avatar styles to Bloub (material, expression). */
export const LEGACY_STYLE_TO_BLOUB: Readonly<
  Record<string, { readonly material: BloubPhase1MaterialId; readonly expression: BloubExpressionId }>
> = {
  dot: { material: "flat", expression: "natural" },
  minimal: { material: "flat", expression: "focus" },
  blush: { material: "flat", expression: "smile" },
  spark: { material: "sticker", expression: "curious" },
  visor: { material: "matrix", expression: "natural" },
  pixel: { material: "matrix", expression: "focus" },
};

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const BLOUB_SHAPE_SET: ReadonlySet<string> = new Set(BLOUB_SHAPES);
const BLOUB_EXPRESSION_SET: ReadonlySet<string> = new Set(BLOUB_EXPRESSIONS);
const BLOUB_MATERIAL_SET: ReadonlySet<string> = new Set(BLOUB_MATERIALS);
const BLOUB_PHASE1_MATERIAL_SET: ReadonlySet<string> = new Set(BLOUB_PHASE1_MATERIALS);
const BLOUB_VIEW_SET: ReadonlySet<string> = new Set(BLOUB_VIEWS);

const USER_SHAPES: readonly BloubShapeId[] = [
  "circle",
  "squircle",
  "pebble",
  "cloud",
  "droplet",
  "capsule",
  "hexagon",
];
const USER_EXPRESSIONS: readonly BloubExpressionId[] = ["natural", "smile", "curious", "focus"];
const SEED_COLORS: readonly string[] = [
  "#1e86fc",
  "#905afa",
  "#15b8a3",
  "#13c16f",
  "#fe6a10",
  "#f93498",
  "#f69312",
  "#fb2c3f",
  "#a16c39",
];
const BOT_SEED_MATERIALS: readonly BloubPhase1MaterialId[] = ["flat", "flat", "sticker", "matrix"];

export function isBloubShapeId(value: string | null | undefined): value is BloubShapeId {
  return typeof value === "string" && BLOUB_SHAPE_SET.has(value);
}

export function isBloubExpressionId(value: string | null | undefined): value is BloubExpressionId {
  return typeof value === "string" && BLOUB_EXPRESSION_SET.has(value);
}

export function isBloubMaterialId(value: string | null | undefined): value is BloubMaterialId {
  return typeof value === "string" && BLOUB_MATERIAL_SET.has(value);
}

export function isBloubPhase1MaterialId(value: string | null | undefined): value is BloubPhase1MaterialId {
  return typeof value === "string" && BLOUB_PHASE1_MATERIAL_SET.has(value);
}

export function isBloubViewId(value: string | null | undefined): value is BloubViewId {
  return typeof value === "string" && BLOUB_VIEW_SET.has(value);
}

export function isHexColor(value: string | null | undefined): value is string {
  return typeof value === "string" && HEX_COLOR_RE.test(value.trim());
}

/** Deterministic 32-bit FNV-1a hash shared across desktop, mobile, and sidecar. */
export function fnv1a32(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

export interface ResolvedBloubAvatar {
  readonly shape: BloubShapeId;
  readonly color: string;
  readonly expression: BloubExpressionId;
  readonly material: BloubMaterialId;
  readonly view: BloubViewId;
}

/** Deterministically derives a Bloub avatar from any stable ID/name seed. */
export function bloubFromSeed(seed: string | null | undefined, kind: "bot" | "user" = "bot"): ResolvedBloubAvatar {
  const key = (seed ?? "").trim() || "deepbot";
  const h1 = fnv1a32(key);
  const h2 = fnv1a32(`${key}#color`);
  const h3 = fnv1a32(`${key}#expr`);
  const h4 = fnv1a32(`${key}#mat`);

  if (kind === "user") {
    return {
      shape: USER_SHAPES[h1 % USER_SHAPES.length] ?? "circle",
      color: SEED_COLORS[h2 % SEED_COLORS.length] ?? DEFAULT_BLOUB_COLOR,
      expression: USER_EXPRESSIONS[h3 % USER_EXPRESSIONS.length] ?? "natural",
      material: "flat",
      view: "auto",
    };
  }
  return {
    shape: BLOUB_SHAPES[h1 % BLOUB_SHAPES.length] ?? DEFAULT_BLOUB_SHAPE,
    color: SEED_COLORS[h2 % SEED_COLORS.length] ?? DEFAULT_BLOUB_COLOR,
    expression: BLOUB_EXPRESSIONS[h3 % BLOUB_EXPRESSIONS.length] ?? DEFAULT_BLOUB_EXPRESSION,
    material: BOT_SEED_MATERIALS[h4 % BOT_SEED_MATERIALS.length] ?? DEFAULT_BLOUB_MATERIAL,
    view: "auto",
  };
}

/** Idempotently maps any Bloub or legacy shape string to a valid BloubShapeId. */
export function resolveBloubShape(raw?: string | null, seed?: string): BloubShapeId {
  const trimmed = raw?.trim();
  if (trimmed) {
    if (isBloubShapeId(trimmed)) return trimmed;
    const mapped = LEGACY_SHAPE_TO_BLOUB[trimmed];
    if (mapped) return mapped;
  }
  return seed?.trim() ? bloubFromSeed(seed, "bot").shape : DEFAULT_BLOUB_SHAPE;
}

/** Maps a legacy `avatarStyle` ID into its corresponding Bloub (material, expression) preset. */
export function mapLegacyAvatarStyle(
  style?: string | null,
): { readonly material: BloubPhase1MaterialId; readonly expression: BloubExpressionId } | undefined {
  const trimmed = style?.trim();
  return trimmed ? LEGACY_STYLE_TO_BLOUB[trimmed] : undefined;
}

export interface BotBloubInput {
  readonly id?: string | undefined;
  readonly shape?: string | null | undefined;
  readonly color?: string | null | undefined;
  readonly avatarStyle?: string | null | undefined;
  readonly avatarExpression?: string | null | undefined;
  readonly avatarMaterial?: string | null | undefined;
  readonly avatarView?: string | null | undefined;
}

/**
 * Pure, idempotent resolver from a Bot record (legacy or Bloub) into canonical Bloub parameters.
 * Preserves existing 6-digit hex colors verbatim so legacy theme accents never jump.
 */
export function resolveBotBloub(input: BotBloubInput): ResolvedBloubAvatar {
  const legacyStyle = mapLegacyAvatarStyle(input.avatarStyle);
  const shape = resolveBloubShape(input.shape, input.id);
  const color = isHexColor(input.color)
    ? input.color.trim()
    : input.id?.trim()
      ? bloubFromSeed(input.id, "bot").color
      : DEFAULT_BLOUB_COLOR;
  const expression: BloubExpressionId = isBloubExpressionId(input.avatarExpression)
    ? input.avatarExpression
    : legacyStyle?.expression ?? DEFAULT_BLOUB_EXPRESSION;
  const material: BloubMaterialId = isBloubMaterialId(input.avatarMaterial)
    ? input.avatarMaterial
    : legacyStyle?.material ?? DEFAULT_BLOUB_MATERIAL;
  const view: BloubViewId = isBloubViewId(input.avatarView) ? input.avatarView : DEFAULT_BLOUB_VIEW;
  return { shape, color, expression, material, view };
}

export interface BloubAvatarPreset {
  readonly shape: BloubShapeId;
  readonly color: string;
  readonly expression: BloubExpressionId;
  readonly material: BloubPhase1MaterialId;
}

export type UserBloubAvatar = BloubAvatarPreset;

/** Validates a persisted or user-supplied personal Bloub avatar preset at system boundaries. */
export function normalizeUserBloubAvatar(raw: unknown): UserBloubAvatar | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const shape = typeof value.shape === "string" ? value.shape.trim() : "";
  const color = typeof value.color === "string" ? value.color.trim() : "";
  const expression = typeof value.expression === "string" ? value.expression.trim() : "";
  const material = typeof value.material === "string" ? value.material.trim() : "";
  if (
    !isBloubShapeId(shape) ||
    !isHexColor(color) ||
    !isBloubExpressionId(expression) ||
    !isBloubPhase1MaterialId(material)
  ) {
    return null;
  }
  return { shape, color, expression, material };
}

/** Picks a fresh Bloub combination for "随机灵感", ensuring it differs from `current` when provided. */
export function randomBloubAvatar(
  current?: Partial<BloubAvatarPreset>,
  rng: () => number = Math.random,
): BloubAvatarPreset {
  const pick = <T>(list: readonly T[]): T => {
    const idx = Math.floor(Math.max(0, Math.min(0.999999, rng())) * list.length);
    return list[idx] ?? list[0]!;
  };
  const colors = BLOUB_COLOR_PALETTE.map((c) => c.light);
  const currentColor = current?.color?.trim().toLowerCase();
  for (let attempt = 0; attempt < 6; attempt++) {
    const next: BloubAvatarPreset = {
      shape: pick(BLOUB_SHAPES),
      color: pick(colors),
      expression: pick(BLOUB_EXPRESSIONS),
      material: pick(BLOUB_PHASE1_MATERIALS),
    };
    if (
      !current ||
      next.shape !== current.shape ||
      next.color.toLowerCase() !== currentColor ||
      next.expression !== current.expression ||
      next.material !== current.material
    ) {
      return next;
    }
  }
  const shapeIdx = (BLOUB_SHAPES.indexOf(current?.shape ?? DEFAULT_BLOUB_SHAPE) + 1) % BLOUB_SHAPES.length;
  const exprIdx = (BLOUB_EXPRESSIONS.indexOf(current?.expression ?? DEFAULT_BLOUB_EXPRESSION) + 1) % BLOUB_EXPRESSIONS.length;
  const matIdx = (BLOUB_PHASE1_MATERIALS.indexOf(current?.material ?? DEFAULT_BLOUB_MATERIAL) + 1) % BLOUB_PHASE1_MATERIALS.length;
  const colorIdx = (colors.findIndex((c) => c.toLowerCase() === currentColor) + 1) % colors.length;
  return {
    shape: BLOUB_SHAPES[shapeIdx] ?? DEFAULT_BLOUB_SHAPE,
    color: colors[colorIdx] ?? DEFAULT_BLOUB_COLOR,
    expression: BLOUB_EXPRESSIONS[exprIdx] ?? DEFAULT_BLOUB_EXPRESSION,
    material: BLOUB_PHASE1_MATERIALS[matIdx] ?? DEFAULT_BLOUB_MATERIAL,
  };
}

/** Deterministic Bloub avatar for a user / account / guest participant, with optional saved customization override. */
export function resolveUserBloub(
  seed?: string | null,
  custom?: Partial<UserBloubAvatar> | null,
): ResolvedBloubAvatar {
  const base = bloubFromSeed(seed, "user");
  if (!custom) return base;
  return {
    shape: isBloubShapeId(custom.shape) ? custom.shape : base.shape,
    color: isHexColor(custom.color) ? custom.color.trim() : base.color,
    expression: isBloubExpressionId(custom.expression) ? custom.expression : base.expression,
    material: isBloubPhase1MaterialId(custom.material) ? custom.material : base.material,
    view: base.view,
  };
}
