import type { Line } from "./attentions.ts";

export type ReplyDraft = {
  messageId: string;
  text: string;
  workId?: string;
};

export function singleLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function quotePreview(message: Pick<Line, "text" | "images">): string {
  const single = singleLine(message.text);
  if (single) return Array.from(single).slice(0, 500).join("");
  return message.images?.length ? "图片" : "";
}

export function createReplyDraft(line: Line): ReplyDraft {
  return {
    messageId: line.id,
    text: quotePreview(line),
    ...(line.workId ? { workId: line.workId } : {}),
  };
}

export function resolveReplySummary(line: Line, allLines: readonly Line[]): string | undefined {
  if (line.replyText !== undefined) {
    return singleLine(line.replyText) || undefined;
  }
  if (line.replyTo) {
    const target = allLines.find((m) => m.id === line.replyTo);
    if (target) return quotePreview(target) || undefined;
  }
  return undefined;
}

export function copyableText(line: Line): string {
  return line.text;
}
