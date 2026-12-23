import { TextView, type TextViewBlock, type TextViewDocument, type TextViewInline } from "nsh/base";
import type { ViewedFile } from "../../../../packages/agent/src/protocol";
import { BoundedByteLru } from "../../../../packages/agent/src/shared/priority-lru";

export interface ImageBoxSize {
  width: number;
  height: number;
}

const MAX_DOCUMENT_NODES = 6000;
const MAX_DOCUMENT_DEPTH = 40;
const MAX_NATURAL_SIZE_CACHE = 512;
const MAX_RESULT_CACHE_ITEMS = 256;
const MAX_RESULT_CACHE_BYTES = 24 * 1024 * 1024;

const naturalSizeCache = new Map<string, ImageBoxSize>();
const resultCache = new BoundedByteLru<ViewedFile>(MAX_RESULT_CACHE_ITEMS, MAX_RESULT_CACHE_BYTES);

/** Looks up a cached resolved Markdown image result (refreshes LRU recency). */
export function getCachedMarkdownImage(key: string): ViewedFile | null {
  if (!key) return null;
  return resultCache.get(key) ?? null;
}

/** Caches a resolved Markdown image result within strict item and byte bounds. */
export function rememberMarkdownImage(key: string, file: ViewedFile): void {
  if (!key || file.meta.kind !== "image" || !file.content) return;
  const bytes = Math.max(1, file.content.length);
  if (bytes > MAX_RESULT_CACHE_BYTES) return;
  resultCache.set(key, file, bytes);
}

/** Evicts a single cached Markdown image result (e.g. on decode error or explicit retry). */
export function evictMarkdownImage(key: string): void {
  if (!key) return;
  resultCache.delete(key);
}

/** Evicts cached Markdown image results and sizes whose scope key starts with `prefix`. */
export function evictMarkdownImagesByScopePrefix(prefix: string): void {
  if (!prefix) return;
  resultCache.deleteWhere((key) => key.startsWith(prefix));
  for (const key of [...naturalSizeCache.keys()]) {
    if (key.startsWith(prefix)) naturalSizeCache.delete(key);
  }
}

export function clearMarkdownImageCache(): void {
  resultCache.clear();
}

/** Looks up the cached natural pixel dimensions for a previously decoded Markdown image. */
export function getCachedMarkdownImageSize(key: string): ImageBoxSize | null {
  if (!key) return null;
  const hit = naturalSizeCache.get(key);
  if (!hit) return null;
  naturalSizeCache.delete(key);
  naturalSizeCache.set(key, hit);
  return hit;
}

/** Caches natural pixel dimensions so remounted/revisited Markdown images reserve their exact height immediately. */
export function rememberMarkdownImageSize(key: string, size: ImageBoxSize): void {
  if (!key || !Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
    return;
  }
  if (naturalSizeCache.has(key)) naturalSizeCache.delete(key);
  naturalSizeCache.set(key, { width: size.width, height: size.height });
  if (naturalSizeCache.size > MAX_NATURAL_SIZE_CACHE) {
    const oldest = naturalSizeCache.keys().next().value;
    if (oldest !== undefined) naturalSizeCache.delete(oldest);
  }
}

export function clearMarkdownImageSizeCache(): void {
  naturalSizeCache.clear();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRequestedDimension(raw: number | `${number}%` | undefined, limit: number): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === "string" && raw.endsWith("%")) {
    const pct = Number(raw.slice(0, -1));
    if (Number.isFinite(pct) && pct > 0) {
      return Math.max(24, (limit * Math.min(100, pct)) / 100);
    }
  }
  return undefined;
}

/** Scales an image box to fit within maxWidth x maxHeight while keeping aspect ratio and a readable fallback size. */
export function fitMarkdownImageBox(
  natural: ImageBoxSize | null,
  requested: { width?: number | `${number}%` | undefined; height?: number | `${number}%` | undefined },
  maxWidth: number,
  maxHeight: number,
): ImageBoxSize {
  const safeMaxW = Math.max(48, maxWidth);
  const safeMaxH = Math.max(48, maxHeight);
  const reqW = parseRequestedDimension(requested.width, safeMaxW);
  const reqH = parseRequestedDimension(requested.height, safeMaxH);
  const hasNatural = Boolean(natural && Number.isFinite(natural.width) && Number.isFinite(natural.height) && natural.width > 0 && natural.height > 0);
  let w = reqW ?? (hasNatural ? natural!.width : undefined);
  let h = reqH ?? (hasNatural ? natural!.height : undefined);
  if (w !== undefined && h === undefined && hasNatural) {
    h = (w * natural!.height) / natural!.width;
  } else if (h !== undefined && w === undefined && hasNatural) {
    w = (h * natural!.width) / natural!.height;
  }
  if (!w || !h || w <= 0 || h <= 0) {
    return {
      width: Math.min(safeMaxW, 360),
      height: Math.min(safeMaxH, 200),
    };
  }
  const scale = Math.min(1, safeMaxW / w, safeMaxH / h);
  return {
    width: Math.max(24, Math.round(w * scale)),
    height: Math.max(24, Math.round(h * scale)),
  };
}

function isImageOnlyContent(inlines: TextViewInline[]): boolean {
  let foundImage = false;
  for (const inline of inlines) {
    if (inline.type === "image") {
      foundImage = true;
    } else if (inline.type === "link") {
      if (!isImageOnlyContent(inline.content)) return false;
      foundImage = true;
    } else if (inline.type === "break" || (inline.type === "text" && inline.text.trim() === "")) {
      continue;
    } else {
      return false;
    }
  }
  return foundImage;
}

function stripImageSeparators(inlines: TextViewInline[]): TextViewInline[] {
  const out: TextViewInline[] = [];
  for (const inline of inlines) {
    if (inline.type === "image") {
      out.push(inline);
    } else if (inline.type === "link") {
      out.push({ ...inline, content: stripImageSeparators(inline.content) });
    }
  }
  return out;
}

function isEmptyLine(inlines: TextViewInline[]): boolean {
  return inlines.every((inline) => inline.type === "text" && inline.text.trim() === "");
}

function splitParagraphByBreaks(inlines: TextViewInline[]): TextViewInline[][] {
  const lines: TextViewInline[][] = [[]];
  for (const inline of inlines) {
    if (inline.type === "break") {
      lines.push([]);
    } else {
      lines[lines.length - 1]!.push(inline);
    }
  }
  return lines;
}

function normalizeParagraph(block: Extract<TextViewBlock, { type: "paragraph" }>): { blocks: TextViewBlock[]; changed: boolean } {
  if (isImageOnlyContent(block.content)) {
    const stripped = stripImageSeparators(block.content);
    if (stripped.length !== block.content.length) {
      return { blocks: [{ ...block, content: stripped }], changed: true };
    }
    return { blocks: [block], changed: false };
  }
  if (!block.content.some((inline) => inline.type === "break")) {
    return { blocks: [block], changed: false };
  }
  const lines = splitParagraphByBreaks(block.content);
  if (!lines.some((line) => isImageOnlyContent(line))) {
    return { blocks: [block], changed: false };
  }
  const out: TextViewBlock[] = [];
  let textLines: TextViewInline[][] = [];
  let imageInlines: TextViewInline[] = [];

  const flushText = () => {
    while (textLines.length > 0 && isEmptyLine(textLines[0]!)) textLines.shift();
    while (textLines.length > 0 && isEmptyLine(textLines[textLines.length - 1]!)) textLines.pop();
    if (textLines.length === 0) return;
    const content: TextViewInline[] = [];
    for (let i = 0; i < textLines.length; i++) {
      if (i > 0) content.push({ type: "break" });
      content.push(...textLines[i]!);
    }
    out.push({ type: "paragraph", content });
    textLines = [];
  };

  const flushImages = () => {
    if (imageInlines.length === 0) return;
    out.push({ type: "paragraph", content: imageInlines });
    imageInlines = [];
  };

  for (const line of lines) {
    if (isImageOnlyContent(line)) {
      flushText();
      imageInlines.push(...stripImageSeparators(line));
    } else if (imageInlines.length > 0 && isEmptyLine(line)) {
      continue;
    } else {
      flushImages();
      textLines.push(line);
    }
  }
  flushText();
  flushImages();
  return out.length > 0 ? { blocks: out, changed: true } : { blocks: [block], changed: false };
}

/**
 * Normalizes image-only paragraphs and splits standalone image lines out of mixed paragraphs so
 * Markdown images render as block columns instead of inline text attachments.
 */
export function normalizeImageBlocks(blocks: TextViewBlock[]): { blocks: TextViewBlock[]; changed: boolean } {
  let changed = false;
  const nextBlocks: TextViewBlock[] = [];
  for (const block of blocks) {
    if (block.type === "paragraph") {
      const normalized = normalizeParagraph(block);
      if (normalized.changed) changed = true;
      nextBlocks.push(...normalized.blocks);
      continue;
    }
    if (block.type === "blockquote" || block.type === "details") {
      const inner = normalizeImageBlocks(block.children);
      if (inner.changed) changed = true;
      nextBlocks.push(inner.changed ? { ...block, children: inner.blocks } : block);
      continue;
    }
    if (block.type === "list") {
      let listChanged = false;
      const items = block.items.map((item) => {
        const inner = normalizeImageBlocks(item.children);
        if (!inner.changed) return item;
        listChanged = true;
        return { ...item, children: inner.blocks };
      });
      if (listChanged) changed = true;
      nextBlocks.push(listChanged ? { ...block, items } : block);
      continue;
    }
    if (block.type === "custom" && block.children?.length) {
      const inner = normalizeImageBlocks(block.children);
      if (inner.changed) changed = true;
      nextBlocks.push(inner.changed ? { ...block, children: inner.blocks } : block);
      continue;
    }
    nextBlocks.push(block);
  }
  return { blocks: nextBlocks, changed };
}

function measureDocumentTree(value: unknown, depth: number, counter: { count: number }): void {
  if (typeof value !== "object" || value === null) return;
  if (++counter.count > MAX_DOCUMENT_NODES || depth > MAX_DOCUMENT_DEPTH) {
    throw new Error("文档结构复杂");
  }
  if (Array.isArray(value)) {
    for (const item of value) measureDocumentTree(item, depth + 1, counter);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) measureDocumentTree(item, depth + 1, counter);
  }
}

/** Parses Markdown while enforcing node/depth bounds and keeping embedded images intact. */
export function sanitizeMarkdownDocument(raw: string, options?: { html?: boolean }): TextViewDocument | null {
  try {
    const parsed = TextView.parse(raw, { html: options?.html ?? false });
    measureDocumentTree(parsed, 0, { count: 0 });
    const top = normalizeImageBlocks(parsed.blocks);
    const footnotes = parsed.footnotes?.map((note) => {
      const inner = normalizeImageBlocks(note.children);
      return inner.changed ? { ...note, children: inner.blocks } : note;
    });
    return {
      blocks: top.blocks,
      ...(footnotes ? { footnotes } : {}),
    };
  } catch {
    return null;
  }
}
