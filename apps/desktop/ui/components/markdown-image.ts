import { TextView, type TextViewBlock, type TextViewDocument, type TextViewInline } from "nsh/base";

export interface ImageBoxSize {
  width: number;
  height: number;
}

const MAX_DOCUMENT_NODES = 6000;
const MAX_DOCUMENT_DEPTH = 40;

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

/**
 * Strips whitespace-only text and soft-break nodes inside image-only paragraphs so consecutive
 * image lines render as full block columns instead of shrinking to inline line-height icons.
 */
export function normalizeImageBlocks(blocks: TextViewBlock[]): { blocks: TextViewBlock[]; changed: boolean } {
  let changed = false;
  const nextBlocks = blocks.map((block): TextViewBlock => {
    if (block.type === "paragraph") {
      if (!isImageOnlyContent(block.content)) return block;
      const stripped = stripImageSeparators(block.content);
      if (stripped.length !== block.content.length) {
        changed = true;
        return { ...block, content: stripped };
      }
      return block;
    }
    if (block.type === "blockquote") {
      const inner = normalizeImageBlocks(block.children);
      if (inner.changed) {
        changed = true;
        return { ...block, children: inner.blocks };
      }
      return block;
    }
    if (block.type === "list") {
      let listChanged = false;
      const items = block.items.map((item) => {
        const inner = normalizeImageBlocks(item.children);
        if (!inner.changed) return item;
        listChanged = true;
        return { ...item, children: inner.blocks };
      });
      if (listChanged) {
        changed = true;
        return { ...block, items };
      }
      return block;
    }
    if (block.type === "details") {
      const inner = normalizeImageBlocks(block.children);
      if (inner.changed) {
        changed = true;
        return { ...block, children: inner.blocks };
      }
      return block;
    }
    if (block.type === "custom" && block.children?.length) {
      const inner = normalizeImageBlocks(block.children);
      if (inner.changed) {
        changed = true;
        return { ...block, children: inner.blocks };
      }
    }
    return block;
  });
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
