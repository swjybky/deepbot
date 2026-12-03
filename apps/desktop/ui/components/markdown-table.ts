import { TextView, type TextViewBlock, type TextViewDocument, type TextViewInline, type TextViewTable } from "nsh/base";
import { normalizeImageBlocks } from "./markdown-image";

export const TABLE_NODE_NAME = "deepbot-table";

export interface TableColumnPlan {
  columns: number;
  preferredWidths: number[];
  minWidths: number[];
  totalMinWidth: number;
  desiredWidth: number;
  maxTableWidth?: number;
  gridTemplateColumns: string;
  hasFlexColumn: boolean;
}

type TableCellData = TextViewTable["head"][number];
type ColumnAlign = NonNullable<TextViewTable["align"]>[number];

const COMPACT_MAX = 152;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTableCell(value: unknown): value is TableCellData {
  if (!isRecord(value) || !Array.isArray(value.content)) return false;
  if (value.colspan !== undefined && (typeof value.colspan !== "number" || !Number.isFinite(value.colspan))) return false;
  return value.content.every((node) => isRecord(node) && typeof node.type === "string");
}

function isColumnAlign(value: unknown): value is ColumnAlign {
  return value === "none" || value === "left" || value === "center" || value === "right";
}

/** Runtime guard validating custom node payloads carrying a parsed TextViewTable. */
export function isTextViewTable(value: unknown): value is TextViewTable {
  if (!isRecord(value) || !Array.isArray(value.head) || !value.head.every(isTableCell)) return false;
  if (value.rows !== undefined && (!Array.isArray(value.rows) || !value.rows.every((row) => Array.isArray(row) && row.every(isTableCell)))) return false;
  if (value.align !== undefined && (!Array.isArray(value.align) || !value.align.every(isColumnAlign))) return false;
  return true;
}

function cellSpan(cell: TableCellData): number {
  return typeof cell.colspan === "number" && Number.isFinite(cell.colspan) && cell.colspan >= 1 ? Math.floor(cell.colspan) : 1;
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

interface MeasureState {
  lineWidth: number;
  maxLineWidth: number;
  tokenWidth: number;
  longestTokenWidth: number;
}

function finishToken(state: MeasureState) {
  if (state.tokenWidth > state.longestTokenWidth) state.longestTokenWidth = state.tokenWidth;
  state.tokenWidth = 0;
}

function finishLine(state: MeasureState) {
  finishToken(state);
  if (state.lineWidth > state.maxLineWidth) state.maxLineWidth = state.lineWidth;
  state.lineWidth = 0;
}

function pushTextRun(state: MeasureState, value: string, isHead: boolean, boldScale: number, monospace: boolean) {
  const cjkUnit = monospace ? 13 : isHead ? 13 : 14;
  const asciiUnit = monospace ? 8.2 : isHead ? 8.2 : 8.8;
  for (const ch of value) {
    if (ch === "\n") {
      finishLine(state);
      continue;
    }
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x20 || code === 0x09 || code === 0x0d) {
      finishToken(state);
      state.lineWidth += 4.5 * boldScale;
      continue;
    }
    if (isWideCodePoint(code)) {
      finishToken(state);
      state.lineWidth += cjkUnit * boldScale;
      continue;
    }
    const step = asciiUnit * boldScale;
    state.lineWidth += step;
    state.tokenWidth += step;
  }
}

function measureInlineList(inlines: TextViewInline[], state: MeasureState, isHead: boolean, boldScale: number) {
  for (const inline of inlines) {
    switch (inline.type) {
      case "text":
        pushTextRun(state, inline.text, isHead, boldScale, false);
        break;
      case "strong":
        measureInlineList(inline.content, state, isHead, boldScale * 1.05);
        break;
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "highlight":
      case "link":
        measureInlineList(inline.content, state, isHead, boldScale);
        break;
      case "superscript":
      case "subscript":
      case "small":
        measureInlineList(inline.content, state, isHead, boldScale * 0.85);
        break;
      case "code":
      case "keyboard": {
        const text = inline.type === "code" ? inline.code : inline.text;
        state.lineWidth += 6;
        pushTextRun(state, text, isHead, boldScale, true);
        break;
      }
      case "break":
        finishLine(state);
        break;
      case "math":
        pushTextRun(state, inline.tex, isHead, boldScale, true);
        break;
      case "footnoteReference":
        pushTextRun(state, `[${inline.index}]`, isHead, boldScale * 0.85, false);
        break;
      case "image":
        finishToken(state);
        state.lineWidth += typeof inline.width === "number" && inline.width > 0 ? inline.width : 20;
        break;
      case "custom":
        if (inline.content?.length) measureInlineList(inline.content, state, isHead, boldScale);
        else if (inline.text) pushTextRun(state, inline.text, isHead, boldScale, false);
        break;
    }
  }
}

function measureCell(content: TextViewInline[], isHead: boolean): { naturalWidth: number; longestTokenWidth: number } {
  const state: MeasureState = { lineWidth: 0, maxLineWidth: 0, tokenWidth: 0, longestTokenWidth: 0 };
  measureInlineList(content, state, isHead, 1);
  finishLine(state);
  return { naturalWidth: state.maxLineWidth, longestTokenWidth: state.longestTokenWidth };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

const tablePlanCache = new WeakMap<TextViewTable, TableColumnPlan>();

/** Computes responsive column track definitions that keep 2-3 column tables readable without clipping. */
export function planTableColumns(table: TextViewTable): TableColumnPlan {
  const cached = tablePlanCache.get(table);
  if (cached) return cached;
  const plan = computeTableColumns(table);
  tablePlanCache.set(table, plan);
  return plan;
}

function computeTableColumns(table: TextViewTable): TableColumnPlan {
  const rows = table.rows ?? [];
  const spanSum = (cells: TableCellData[]) => cells.reduce((sum, cell) => sum + cellSpan(cell), 0);
  const columns = Math.max(1, spanSum(table.head), ...rows.map(spanSum));
  const maxNatural = new Array<number>(columns).fill(0);
  const longestTokens = new Array<number>(columns).fill(0);

  const visitRow = (cells: TableCellData[], isHead: boolean) => {
    let col = 0;
    for (const cell of cells) {
      if (col >= columns) break;
      const span = Math.min(cellSpan(cell), columns - col);
      if (span === 1) {
        const measured = measureCell(cell.content, isHead);
        if (measured.naturalWidth > maxNatural[col]!) maxNatural[col] = measured.naturalWidth;
        if (measured.longestTokenWidth > longestTokens[col]!) longestTokens[col] = measured.longestTokenWidth;
      }
      col += span;
    }
  };

  visitRow(table.head, true);
  for (const row of rows) visitRow(row, false);

  const preferredWidths = maxNatural.map((width) => Math.ceil(Math.max(48, width + 26)));
  const minWidths = preferredWidths.map((pref, col) => {
    let minW: number;
    if (pref <= 92) minW = Math.min(pref, 72);
    else if (pref <= COMPACT_MAX) minW = Math.round(clamp(pref * 0.58, 68, 96));
    else minW = columns <= 2 ? 128 : columns === 3 ? 116 : 120;

    if (columns >= 4 && longestTokens[col]! > 120) {
      minW = Math.max(minW, Math.min(Math.ceil(longestTokens[col]! + 24), 156));
    }
    return minW;
  });

  const hasFlexColumn = preferredWidths.some((pref) => pref > COMPACT_MAX);
  const tracks = preferredWidths.map((pref, col) => {
    const minW = minWidths[col]!;
    if (!hasFlexColumn) return `minmax(${minW}px, ${Math.max(minW, pref)}px)`;
    if (pref <= COMPACT_MAX) {
      const cap = Math.max(minW, Math.min(pref, columns <= 3 ? 144 : 136));
      return `minmax(${minW}px, ${cap}px)`;
    }
    const weight = Number(Math.sqrt(pref).toFixed(2));
    return `minmax(${minW}px, ${weight}fr)`;
  });

  const totalMinWidth = minWidths.reduce((sum, width) => sum + width, 0);
  const desiredWidth = Math.ceil(preferredWidths.reduce((sum, width) => sum + width, 0) + 2);
  const maxTableWidth = hasFlexColumn ? undefined : desiredWidth;

  return {
    columns,
    preferredWidths,
    minWidths,
    totalMinWidth,
    desiredWidth,
    ...(maxTableWidth === undefined ? {} : { maxTableWidth }),
    gridTemplateColumns: tracks.join(" "),
    hasFlexColumn,
  };
}

function stripQuotePrefix(line: string): string {
  return line.replace(/^\s*(?:>\s*)+/, "");
}

function isFenceMarker(line: string): string | undefined {
  return /^\s*(?:([-+*]|\d+[.)])\s+)?(`{3,}|~{3,})/.exec(stripQuotePrefix(line))?.[2];
}

function isTableDelimiter(line: string): boolean {
  const trimmed = stripQuotePrefix(line).trim();
  if (!trimmed) return false;
  return /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?$/.test(trimmed) || /^\|\s*:?-+:?\s*\|$/.test(trimmed);
}

function startsTable(lines: string[], index: number): boolean {
  const header = lines[index];
  const delimiter = lines[index + 1];
  if (!header || !delimiter) return false;
  if (isFenceMarker(header) || isFenceMarker(delimiter)) return false;
  const cleanHeader = stripQuotePrefix(header);
  if (!cleanHeader.trim() || !cleanHeader.includes("|")) return false;
  return isTableDelimiter(delimiter);
}

/** Single line breaks stay line breaks (chat replies use them as paragraphs); fenced code and Markdown tables are left as written. */
export function keepLineBreaks(markdown: string): string {
  let fence = "";
  let inTable = false;
  const lines = markdown.split("\n");
  return lines.map((line, index) => {
    const marker = isFenceMarker(line);
    if (fence) {
      const end = stripQuotePrefix(line).trim();
      if (marker && end === marker && marker[0] === fence[0] && marker.length >= fence.length) fence = "";
      return line;
    }
    if (marker) {
      fence = marker;
      inTable = false;
      return line;
    }

    if (!inTable && startsTable(lines, index)) {
      inTable = true;
      return line;
    }
    if (inTable) {
      const trimmed = stripQuotePrefix(line).trim();
      if (!trimmed || (!isTableDelimiter(line) && !stripQuotePrefix(line).includes("|"))) {
        inTable = false;
      } else {
        return line;
      }
    }

    const next = lines[index + 1];
    if (!line.trim() || !next?.trim()) return line;
    if (startsTable(lines, index + 1)) return line;
    return `${line}  `;
  }).join("\n");
}

function replaceTableBlocks(blocks: TextViewBlock[]): { blocks: TextViewBlock[]; replaced: boolean } {
  let replaced = false;
  const nextBlocks = blocks.map((block): TextViewBlock => {
    if (block.type === "table") {
      replaced = true;
      return {
        type: "custom",
        name: TABLE_NODE_NAME,
        data: {
          ...(block.align ? { align: block.align } : {}),
          head: block.head,
          ...(block.rows ? { rows: block.rows } : {}),
        },
      };
    }
    if (block.type === "blockquote") {
      const inner = replaceTableBlocks(block.children);
      if (inner.replaced) {
        replaced = true;
        return { ...block, children: inner.blocks };
      }
      return block;
    }
    if (block.type === "list") {
      let listChanged = false;
      const items = block.items.map((item) => {
        const inner = replaceTableBlocks(item.children);
        if (!inner.replaced) return item;
        listChanged = true;
        return { ...item, children: inner.blocks };
      });
      if (listChanged) {
        replaced = true;
        return { ...block, items };
      }
      return block;
    }
    if (block.type === "details") {
      const inner = replaceTableBlocks(block.children);
      if (inner.replaced) {
        replaced = true;
        return { ...block, children: inner.blocks };
      }
      return block;
    }
    if (block.type === "custom" && block.children?.length) {
      const inner = replaceTableBlocks(block.children);
      if (inner.replaced) {
        replaced = true;
        return { ...block, children: inner.blocks };
      }
    }
    return block;
  });
  return { blocks: nextBlocks, replaced };
}

type PreparedMarkdown = { markdown: string | null; document: TextViewDocument | null };
const MARKDOWN_CACHE_MAX_ENTRIES = 256;
const MARKDOWN_CACHE_MAX_CHARS = 2 * 1024 * 1024;
const markdownCache = new Map<string, PreparedMarkdown>();
let markdownCacheChars = 0;

function getCachedMarkdown(raw: string): PreparedMarkdown | undefined {
  const hit = markdownCache.get(raw);
  if (!hit) return undefined;
  markdownCache.delete(raw);
  markdownCache.set(raw, hit);
  return hit;
}

function setCachedMarkdown(raw: string, value: PreparedMarkdown) {
  if (raw.length > 64 * 1024) return;
  if (markdownCache.has(raw)) {
    markdownCache.delete(raw);
    markdownCacheChars -= raw.length;
  }
  markdownCache.set(raw, value);
  markdownCacheChars += raw.length;
  while (markdownCache.size > MARKDOWN_CACHE_MAX_ENTRIES || markdownCacheChars > MARKDOWN_CACHE_MAX_CHARS) {
    const oldest = markdownCache.keys().next().value;
    if (oldest === undefined) break;
    markdownCache.delete(oldest);
    markdownCacheChars -= oldest.length;
  }
}

const TABLE_DELIMITER_RE = /^\s*(?:>\s*)*\|?\s*:?-{1,}:?\s*\|/m;

/** Normalizes line breaks, replaces parsed Markdown table blocks, and converts consecutive image lines into image block columns. */
export function prepareMarkdown(raw: string): PreparedMarkdown {
  const cached = getCachedMarkdown(raw);
  if (cached) return cached;
  const normalized = keepLineBreaks(raw);
  const maybeTable = TABLE_DELIMITER_RE.test(normalized) || /<table\b/i.test(normalized);
  const maybeImage = normalized.includes("![");
  if (!maybeTable && !maybeImage) {
    const result: PreparedMarkdown = { markdown: normalized, document: null };
    setCachedMarkdown(raw, result);
    return result;
  }
  const parsed = TextView.parse(normalized);
  const tables = maybeTable ? replaceTableBlocks(parsed.blocks) : { blocks: parsed.blocks, replaced: false };
  const images = maybeImage ? normalizeImageBlocks(tables.blocks) : { blocks: tables.blocks, changed: false };
  let footnotesChanged = false;
  const footnotes = parsed.footnotes?.map((note) => {
    const ft = maybeTable ? replaceTableBlocks(note.children) : { blocks: note.children, replaced: false };
    const fi = maybeImage ? normalizeImageBlocks(ft.blocks) : { blocks: ft.blocks, changed: false };
    if (!ft.replaced && !fi.changed) return note;
    footnotesChanged = true;
    return { ...note, children: fi.blocks };
  });
  const result: PreparedMarkdown = !tables.replaced && !images.changed && !footnotesChanged
    ? { markdown: normalized, document: null }
    : {
        markdown: null,
        document: {
          blocks: images.blocks,
          ...(footnotes ? { footnotes } : {}),
        },
      };
  setCachedMarkdown(raw, result);
  return result;
}
