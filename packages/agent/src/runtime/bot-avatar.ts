import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import {
  BOT_AVATAR_IMAGE_MAX_BYTES,
  BOT_AVATAR_IMAGE_STORED_MAX_BYTES,
  BOT_AVATAR_STYLES,
  CHAT_IMAGE_PIXELS,
  type BotAvatarStyle,
} from "../protocol.ts";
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
