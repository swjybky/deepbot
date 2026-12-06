import {
  PREVIEW_LIMIT,
  parseMarkdownImageTarget,
  previewImageKey,
  validMeta,
  type PreviewMeta,
  type PreviewSource,
} from "../../../packages/agent/src/preview.ts";
import type { PreviewSinkFactory } from "../../../packages/agent/src/multihost/preview-receiver.ts";
import { base64 } from "../../../packages/agent/src/multihost/control-wire.ts";
import { sha256Hex } from "./crypto.ts";
export {
  createMarkdownImageLoader,
  type InlineMarkdownImageSource,
  type MessageMarkdownImageTarget,
} from "../../../packages/agent/src/shared/inline-image-loader.ts";

export function markdownBubbleImageMaxWidth(listWidth: number): number {
  const base = listWidth > 0 ? listWidth : 360;
  const bubbleMax = Math.floor(base * 0.85);
  return Math.min(360, Math.max(160, bubbleMax - 32));
}

export function fileLinkDisplayName(path: string): string {
  return path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || "文件";
}

export async function resolveMessageImagePreview(
  messageId: string,
  href: string,
  alt?: string,
): Promise<{ name: string; source: Extract<PreviewSource, { kind: "messageImage" }> } | null> {
  const target = parseMarkdownImageTarget(href);
  if (target.kind !== "file") return null;
  const imageKey = await previewImageKey(href);
  if (!imageKey) return null;
  const name = alt?.trim() || target.path.split(/[/\\]/).pop() || "图片";
  return {
    name,
    source: { kind: "messageImage", messageId, imageKey },
  };
}

const DEFAULT_MAX_IN_FLIGHT_BYTES = 24 * 1024 * 1024;
const SUPPORTED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** Bounded in-memory sink for one-shot inline Markdown images delivered over the authenticated preview stream. */
export function createInlineImageSink(maxInFlightBytes = DEFAULT_MAX_IN_FLIGHT_BYTES): PreviewSinkFactory {
  let reservedBytes = 0;
  return async (meta: PreviewMeta) => {
    if (meta.kind !== "image" || !SUPPORTED_IMAGE_MIMES.has(meta.mime)) {
      throw new Error("目标不是支持的图片格式");
    }
    if (!validMeta(meta) || meta.bytes < 1 || meta.bytes > PREVIEW_LIMIT.image) {
      throw new Error("图片大小无效");
    }
    if (reservedBytes + meta.bytes > maxInFlightBytes) {
      throw new Error("同时加载的图片过大，请稍后重试");
    }
    reservedBytes += meta.bytes;
    let parts: Uint8Array[] = [];
    let length = 0;
    let released = false;
    const free = () => {
      if (released) return;
      released = true;
      parts = [];
      reservedBytes = Math.max(0, reservedBytes - meta.bytes);
    };
    return {
      append: async (bytes) => {
        if (released || bytes.length === 0 || length + bytes.length > meta.bytes) {
          throw new Error("图片分块写入失败");
        }
        parts.push(bytes);
        length += bytes.length;
      },
      finish: async (sha) => {
        if (released || length !== meta.bytes || !/^[0-9a-f]{64}$/.test(sha)) {
          throw new Error("图片未完整接收");
        }
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const part of parts) {
          bytes.set(part, offset);
          offset += part.length;
        }
        parts = [];
        try {
          if (await sha256Hex(bytes) !== sha) {
            throw new Error("图片校验失败");
          }
          if (released) {
            throw new Error("预览已关闭");
          }
          return `data:${meta.mime};base64,${base64(bytes)}`;
        } finally {
          free();
        }
      },
      release: async () => {
        free();
      },
    };
  };
}

export const inlineImageSink = createInlineImageSink();
