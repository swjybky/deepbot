import type { Line } from "./attentions.ts";
import type { Message, MessageWorkRole } from "../../../packages/agent/src/protocol.ts";
import { isViewerMessage } from "../../../packages/agent/src/wire-values.ts";

export function projectMessage(m: Message, guestAccountId?: string): Line {
  const mine = isViewerMessage(m.author, guestAccountId);
  const workTitle = m.workTitle ? singleLine(m.workTitle) : "";
  return {
    id: m.id, mine, kind: m.kind, text: m.text, time: m.createdAt, images: m.images,
    ...(m.files?.length ? { files: m.files } : {}),
    ...(!mine && m.author.kind === "person" ? { authorName: m.author.name || "另一位参与者" } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.replyText ? { replyText: m.replyText } : {}),
    ...(m.attentionId ? { attentionId: m.attentionId } : {}),
    ...(m.workId ? { workId: m.workId } : {}),
    ...(workTitle ? { workTitle, workRole: m.workRole ?? (m.kind === "result" ? "delivery" : "receipt") } : {}),
  };
}

export type MessageWorkBadge = {
  role: MessageWorkRole;
  title: string;
  label: string;
};

export function resolveMessageWorkBadge(
  line: Pick<Line, "mine" | "kind" | "workTitle" | "workRole">,
): MessageWorkBadge | null {
  if (line.mine || !line.workTitle) return null;
  const title = singleLine(line.workTitle);
  if (!title) return null;
  const role: MessageWorkRole = line.workRole ?? (line.kind === "result" ? "delivery" : "receipt");
  return {
    role,
    title,
    label: `${role === "delivery" ? "事项交付" : "事项动态"} · ${title}`,
  };
}

export type ReplyDraft = {
  messageId: string;
  text: string;
  workId?: string;
};

export function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function quotePreview(message: Pick<Line, "text" | "images" | "files">): string {
  const single = singleLine(message.text);
  if (single) return Array.from(single).slice(0, 500).join("");
  return message.files?.[0]?.name ?? (message.images?.length ? "图片" : "");
}

export function createReplyDraft(line: Line): ReplyDraft {
  return {
    messageId: line.id,
    text: quotePreview(line),
    ...(line.workId ? { workId: line.workId } : {}),
  };
}

const lineIndexCache = new WeakMap<readonly Line[], Map<string, Line>>();

function getLineIndex(allLines: readonly Line[]): Map<string, Line> {
  let index = lineIndexCache.get(allLines);
  if (!index) {
    index = new Map();
    for (const line of allLines) index.set(line.id, line);
    lineIndexCache.set(allLines, index);
  }
  return index;
}

export function resolveReplySummary(line: Line, allLines: readonly Line[] | ReadonlyMap<string, Line>): string | undefined {
  if (line.replyText !== undefined) {
    return singleLine(line.replyText) || undefined;
  }
  if (line.replyTo) {
    const target = allLines instanceof Map ? allLines.get(line.replyTo) : getLineIndex(allLines as readonly Line[]).get(line.replyTo);
    if (target) return quotePreview(target) || undefined;
  }
  return undefined;
}

export function copyableText(line: Line): string {
  return line.text || line.files?.map(file => file.name).join("\n") || "";
}

export type MessageMenuAnchor = {
  top: number;
  height: number;
  left?: number;
  width?: number;
};

export type MessageMenuLayoutInput = {
  anchor: MessageMenuAnchor;
  viewportHeight: number;
  topInset: number;
  bottomInset: number;
  hasWorkTitle: boolean;
  workRole?: MessageWorkRole;
  imageCount: number;
  text: string;
  markdown: boolean;
  measuredPreviewHeight?: number;
  measuredMenuHeight?: number;
  forceTruncated?: boolean;
};

export type MessageMenuLayout = {
  top: number;
  maxBubbleHeight: number;
  maxLines: number;
  truncated: boolean;
  previewText: string;
  menuGap: number;
};

const EDGE_MARGIN = 16;
const MENU_GAP = 10;
const DEFAULT_MENU_HEIGHT = 108;
const LINE_HEIGHT = 25;
const BUBBLE_VERTICAL_PADDING = 20;
const WORK_RECEIPT_OVERHEAD = 30;
const WORK_DELIVERY_OVERHEAD = 40;
const IMAGE_BADGE_OVERHEAD = 28;
const MAX_PREVIEW_CAP = 280;

export function formatMessagePreviewText(
  text: string,
  markdown: boolean,
  maxLines: number,
): { text: string; sliced: boolean } {
  const normalized = text.replace(/\r\n/g, "\n");
  const cleaned = markdown
    ? normalized
        .replace(/^\s*```[^\n]*\n?/gm, "")
        .replace(/^\s*(?:#{1,6}|>)\s*/gm, "")
        .replace(/\*\*|__|`/g, "")
        .replace(/\[([^\]\n]+)\]\([^)\n]+\)/g, "$1")
    : normalized;
  const lines = cleaned
    .replace(/\n\s*\n+/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return { text: "", sliced: false };
  const limit = Math.max(1, maxLines);
  if (lines.length <= limit) return { text: lines.join("\n"), sliced: false };
  const kept = lines.slice(0, limit);
  const last = kept[kept.length - 1]!;
  if (!last.endsWith("…") && !last.endsWith("...")) {
    kept[kept.length - 1] = `${last}…`;
  }
  return { text: kept.join("\n"), sliced: true };
}

export function estimateVisualLines(text: string, charsPerLine = 18): number {
  if (!text) return 0;
  const width = Math.max(1, charsPerLine);
  let total = 0;
  for (const line of text.split("\n")) {
    total += Math.max(1, Math.ceil(Array.from(line).length / width));
  }
  return total;
}

export function computeMessageMenuLayout(input: MessageMenuLayoutInput): MessageMenuLayout {
  const usableTop = Math.max(0, input.topInset) + EDGE_MARGIN;
  const menuHeight =
    input.measuredMenuHeight && input.measuredMenuHeight > 0
      ? input.measuredMenuHeight
      : DEFAULT_MENU_HEIGHT;
  const usableBottom = Math.max(
    usableTop + menuHeight + MENU_GAP + 72,
    input.viewportHeight - Math.max(0, input.bottomInset) - EDGE_MARGIN,
  );
  const usableHeight = usableBottom - usableTop;
  const roomForBubble = Math.max(72, usableHeight - MENU_GAP - menuHeight);
  const previewCap = Math.min(MAX_PREVIEW_CAP, Math.round(usableHeight * 0.38));
  const maxBubbleHeight = Math.max(72, Math.min(previewCap, roomForBubble));
  const overhead =
    BUBBLE_VERTICAL_PADDING +
    (input.hasWorkTitle
      ? input.workRole === "delivery"
        ? WORK_DELIVERY_OVERHEAD
        : WORK_RECEIPT_OVERHEAD
      : 0) +
    (input.imageCount > 0 ? IMAGE_BADGE_OVERHEAD : 0);
  const maxLines = Math.max(
    2,
    Math.min(9, Math.floor(Math.max(50, maxBubbleHeight - overhead) / LINE_HEIGHT)),
  );
  const preview = formatMessagePreviewText(input.text, input.markdown, maxLines);
  const truncated =
    Boolean(input.forceTruncated) ||
    (input.anchor.height > 0
      ? input.anchor.height > maxBubbleHeight + 2
      : preview.sliced || estimateVisualLines(preview.text) > maxLines);
  const effectiveBubbleHeight =
    input.measuredPreviewHeight && input.measuredPreviewHeight > 0
      ? Math.min(input.measuredPreviewHeight, maxBubbleHeight)
      : truncated
        ? maxBubbleHeight
        : input.anchor.height > 0
          ? Math.min(input.anchor.height, maxBubbleHeight)
          : Math.min(
              maxBubbleHeight,
              Math.max(48, overhead + Math.min(maxLines, estimateVisualLines(preview.text)) * LINE_HEIGHT),
            );
  const maxTop = Math.max(usableTop, usableBottom - effectiveBubbleHeight - MENU_GAP - menuHeight);
  const top = Math.max(usableTop, Math.min(input.anchor.top, maxTop));
  return {
    top,
    maxBubbleHeight,
    maxLines,
    truncated,
    previewText: preview.text,
    menuGap: MENU_GAP,
  };
}
