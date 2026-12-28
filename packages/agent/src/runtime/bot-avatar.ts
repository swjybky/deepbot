import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
  BLOUB_EXPRESSIONS,
  BLOUB_MATERIALS,
  BLOUB_SHAPES,
  BLOUB_VIEWS,
  BOT_AVATAR_IMAGE_MAX_BYTES,
  BOT_AVATAR_IMAGE_STORED_MAX_BYTES,
  BOT_AVATAR_STYLES,
  CHAT_IMAGE_PIXELS,
  type BloubExpressionId,
  type BloubMaterialId,
  type BloubShapeId,
  type BloubViewId,
  type Bot,
  type BotAvatarStyle,
} from "../protocol.ts";
import {
  LEGACY_SHAPE_TO_BLOUB,
  isBloubExpressionId,
  isBloubMaterialId,
  isBloubShapeId,
  isBloubViewId,
  mapLegacyAvatarStyle,
  resolveBloubShape,
} from "../bloub-avatar.ts";
import { imageHeader } from "./chat-images.ts";

const DATA_IMAGE_URI_RE = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const BOT_AVATAR_MAX_DIM = 256;

export function normalizeBotAvatarStyle(raw: string): BotAvatarStyle {
  const trimmed = raw.trim();
  if ((BOT_AVATAR_STYLES as readonly string[]).includes(trimmed)) {
    return trimmed as BotAvatarStyle;
  }
  throw new Error("不支持的 Bot 头像款式");
}

/** Validates and idempotently normalizes a Bloub or legacy shape into a canonical BloubShapeId. */
export function normalizeBotShape(raw: string): BloubShapeId {
  const trimmed = raw.trim();
  if (isBloubShapeId(trimmed)) return trimmed;
  const mapped = LEGACY_SHAPE_TO_BLOUB[trimmed];
  if (mapped) return mapped;
  throw new Error(`不支持的 Bot 头像形状（支持：${BLOUB_SHAPES.join(", ")}）`);
}

export function normalizeBotAvatarExpression(raw: string): BloubExpressionId {
  const trimmed = raw.trim();
  if (isBloubExpressionId(trimmed)) return trimmed;
  throw new Error(`不支持的 Bot 头像表情（支持：${BLOUB_EXPRESSIONS.join(", ")}）`);
}

export function normalizeBotAvatarMaterial(raw: string): BloubMaterialId {
  const trimmed = raw.trim();
  if (isBloubMaterialId(trimmed)) return trimmed;
  throw new Error(`不支持的 Bot 头像材质（支持：${BLOUB_MATERIALS.join(", ")}）`);
}

export function normalizeBotAvatarView(raw: string): BloubViewId {
  const trimmed = raw.trim();
  if (isBloubViewId(trimmed)) return trimmed;
  throw new Error(`不支持的 Bot 头像视角（支持：${BLOUB_VIEWS.join(", ")}）`);
}

/**
 * Idempotently migrates a persisted Bot's legacy shape/style fields to canonical Bloub fields.
 * Preserves existing `color`, `avatarStyle`, and custom `avatarImage` without loss.
 */
export function normalizeStoredBotAvatar(bot: Bot): boolean {
  let mutated = false;
  const nextShape = resolveBloubShape(bot.shape, bot.id);
  if (bot.shape !== nextShape) {
    bot.shape = nextShape;
    mutated = true;
  }
  const legacyStyle = mapLegacyAvatarStyle(bot.avatarStyle);
  if (!isBloubExpressionId(bot.avatarExpression)) {
    const nextExpression = legacyStyle?.expression;
    if (nextExpression) {
      bot.avatarExpression = nextExpression;
      mutated = true;
    } else if (bot.avatarExpression !== undefined) {
      delete bot.avatarExpression;
      mutated = true;
    }
  }
  if (!isBloubMaterialId(bot.avatarMaterial)) {
    const nextMaterial = legacyStyle?.material;
    if (nextMaterial) {
      bot.avatarMaterial = nextMaterial;
      mutated = true;
    } else if (bot.avatarMaterial !== undefined) {
      delete bot.avatarMaterial;
      mutated = true;
    }
  }
  if (bot.avatarView !== undefined && !isBloubViewId(bot.avatarView)) {
    delete bot.avatarView;
    mutated = true;
  }
  return mutated;
}

/**
 * Validates and downscales a custom Bot avatar data URI to a compact PNG/JPEG/WebP data URI.
 * Enforces strict magic-byte sniffing and pixel/byte caps at the sidecar command boundary.
 */
export async function normalizeBotAvatarImage(
  raw: string,
  processor: ImageProcessor,
  existing?: string,
): Promise<string> {
  const trimmed = raw.trim();
  const match = DATA_IMAGE_URI_RE.exec(trimmed);
  if (!match?.[2]) {
    throw new Error("头像图片格式无效，请选择 PNG、JPEG 或 WebP 图片");
  }
  const cleanBase64 = match[2].replace(/\s+/g, "");
  if (cleanBase64.length > Math.ceil(BOT_AVATAR_IMAGE_MAX_BYTES / 3) * 4 + 4) {
    throw new Error("头像图片不能超过 6 MiB，请缩小后重试");
  }
  const bytes = Buffer.from(cleanBase64, "base64");
  if (!bytes.length || bytes.toString("base64") !== cleanBase64) {
    throw new Error("头像图片数据无效，请重新选择");
  }
  if (bytes.length > BOT_AVATAR_IMAGE_MAX_BYTES) {
    throw new Error("头像图片不能超过 6 MiB，请缩小后重试");
  }
  const { mimeType, width, height } = imageHeader(bytes);
  if (!width || !height || width * height > CHAT_IMAGE_PIXELS) {
    throw new Error("头像图片像素过多，请裁剪或缩小后重试");
  }

  // Already normalized and compact — preserve verbatim without re-encoding.
  if (
    existing &&
    trimmed === existing &&
    width <= BOT_AVATAR_MAX_DIM &&
    height <= BOT_AVATAR_MAX_DIM &&
    bytes.length <= BOT_AVATAR_IMAGE_STORED_MAX_BYTES
  ) {
    return trimmed;
  }

  // Small already-within-budget images can skip worker round-trip if dimensions and size fit cleanly.
  if (
    width <= BOT_AVATAR_MAX_DIM &&
    height <= BOT_AVATAR_MAX_DIM &&
    bytes.length <= BOT_AVATAR_IMAGE_STORED_MAX_BYTES
  ) {
    return `data:${mimeType};base64,${cleanBase64}`;
  }

  const prepared = await processor.prepare(Uint8Array.from(bytes), mimeType, {
    maxWidth: BOT_AVATAR_MAX_DIM,
    maxHeight: BOT_AVATAR_MAX_DIM,
    maxBytes: BOT_AVATAR_IMAGE_STORED_MAX_BYTES,
  });
  if (!prepared) {
    throw new Error("无法处理头像图片，请另存为 PNG 或 JPEG 后重试");
  }
  const outBytes = Buffer.from(prepared.data, "base64");
  if (!outBytes.length || outBytes.length > BOT_AVATAR_IMAGE_STORED_MAX_BYTES) {
    throw new Error("头像图片压缩后仍过大，请裁剪后重试");
  }
  return `data:${prepared.mimeType};base64,${prepared.data}`;
}
