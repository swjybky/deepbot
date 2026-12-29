import type { EditorSelection } from "nsh/base";
import type { HerdrFileReference, HerdrReplyQuote } from "../../../state/herdr-dock";
import { basename } from "./herdr-files";

export type LineSpan = { startLine: number; endLine: number };

// Native ranges are zero-based and half-open, including when dragged upwards.
export function selectedLines({ anchor, head }: EditorSelection): LineSpan | null {
  if (anchor.line === head.line && anchor.column === head.column) return null;
  const [first, last] = anchor.line <= head.line ? [anchor, head] : [head, anchor];
  return {
    startLine: first.line + 1,
    endLine: last.line + (last.line > first.line && last.column === 0 ? 0 : 1),
  };
}

export function lineBadge(startLine: number, endLine = startLine) {
  return endLine === startLine ? `L${startLine}` : `L${startLine}-L${endLine}`;
}

export function codeReference(path: string, span: LineSpan): HerdrFileReference {
  const badge = lineBadge(span.startLine, span.endLine);
  return { id: path + "#" + badge, path, label: basename(path) + " " + badge, kind: "codeRange", ...span };
}

// Only materialize lines on quote, never while opening or dragging in the editor.
export function codeQuote(filePath: string, content: string, span: LineSpan): HerdrReplyQuote {
  let start = 0;
  for (let i = 1; i < span.startLine; i++) start = content.indexOf("\n", start) + 1;
  let end = start - 1;
  for (let i = span.startLine; i <= span.endLine; i++) {
    end = content.indexOf("\n", end + 1);
    if (end === -1) { end = content.length; break; }
  }
  const text = content.slice(start, end).replace(/\r(?=\n|$)/g, "");
  return { source: "file", filePath, ...span, text };
}

export function quotePreview(text: string) {
  const lines = text.split(/\r?\n/, 4).map(row => row.length > 240 ? row.slice(0, 240) + "…" : row);
  let remaining = 1 - lines.length;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) remaining++;
  return { lines, remaining };
}

export function formatHerdrPrompt(text: string, quote: HerdrReplyQuote | null, refs: HerdrFileReference[], attachments: string[]) {
  const parts: string[] = [];
  if (quote) {
    const { filePath, startLine, endLine } = quote;
    const body = "> " + quote.text.replace(/\r?\n/g, "\n> ");
    if (filePath && startLine) {
      const lines = endLine && endLine !== startLine ? startLine + "-" + endLine : String(startLine);
      parts.push(body + "\n>\n> — " + filePath + ":" + lines);
    } else if (quote.text) parts.push(quote.source === "browser" && filePath ? body + "\n> " + filePath : body);
  }
  if (text.trim()) parts.push(text.trim());
  if (refs.length) parts.push(refs.map(ref =>
    ref.snippet && (ref.kind === "webPage" || ref.kind === "webElement")
      ? "@" + ref.path + "\n> " + ref.snippet.replace(/\r?\n/g, "\n> ")
      : "@" + ref.path + (ref.startLine ? "#" + lineBadge(ref.startLine, ref.endLine) : "")
  ).join("\n"));
  if (attachments.length) parts.push(attachments.join("\n"));
  return parts.join("\n\n");
}
