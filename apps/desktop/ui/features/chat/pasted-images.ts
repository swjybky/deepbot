import { CHAT_IMAGE_BYTES, CHAT_IMAGE_LIMIT } from "../../../../../packages/agent/src/protocol";

export type InputImageFile = {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
};

export type SupportedImageMime = "image/png" | "image/jpeg" | "image/webp";

export function sniffSupportedImageMime(bytes: Uint8Array): SupportedImageMime | null {
  if (
    bytes.length >= 24
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
    && bytes[12] === 0x49 && bytes[13] === 0x48 && bytes[14] === 0x44 && bytes[15] === 0x52
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

const IMG_TAG_RE = /<img\b[^>]*>/gi;
const IMG_SRC_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const DATA_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp)(?:;[^,]*)?;base64,(.+)$/i;

function extensionForMime(mime: SupportedImageMime): string {
  if (mime === "image/png") return "png";
  if (mime === "image/jpeg") return "jpg";
  return "webp";
}

function decodeBase64(encoded: string): Uint8Array | null {
  const clean = encoded.replace(/\s+/g, "");
  if (!clean || (clean.length * 3) / 4 > CHAT_IMAGE_BYTES + 16) return null;
  try {
    const binary = atob(clean);
    if (!binary || binary.length > CHAT_IMAGE_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function extractHtmlDataImageFiles(html: string, limit = CHAT_IMAGE_LIMIT + 1): InputImageFile[] {
  if (!html) return [];
  const files: InputImageFile[] = [];
  const seen = new Set<string>();
  IMG_TAG_RE.lastIndex = 0;
  let tagMatch: RegExpExecArray | null;
  while (files.length < limit && (tagMatch = IMG_TAG_RE.exec(html)) !== null) {
    const srcMatch = IMG_SRC_RE.exec(tagMatch[0]);
    if (!srcMatch) continue;
    const src = (srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? "").trim().replace(/&amp;/gi, "&");
    if (!src || seen.has(src)) continue;
    seen.add(src);

    const dataMatch = DATA_IMAGE_RE.exec(src);
    if (!dataMatch?.[2]) continue;
    const bytes = decodeBase64(dataMatch[2]);
    if (!bytes) continue;
    const mime = sniffSupportedImageMime(bytes);
    if (!mime) continue;

    files.push({
      name: `粘贴图片.${extensionForMime(mime)}`,
      type: mime,
      size: bytes.byteLength,
      arrayBuffer: async () => {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return copy.buffer;
      },
    });
  }
  return files;
}
