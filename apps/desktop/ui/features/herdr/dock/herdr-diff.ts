import type { DiffHunk, DiffLayout, DiffLineRange } from "nsh/base";
import type { HerdrReplyQuote } from "../../../state/herdr-dock";
import type { GitVersions } from "./herdr-git-client";

export function diffNotice(file: GitVersions) {
  if (file.binary) return "二进制文件，无法显示文本差异";
  if (file.tooLarge) return "文件超过 2 MB，已跳过差异计算。可打开原文件查看。";
  if (file.oldValue === file.newValue) return "没有文本差异，可能只变更了文件名或权限";
  return "";
}

export const foldLimit = 2000;

// A large append, new file or truncation has a known, exact delta. Render
// only its leading rows until expansion. Never approximate a replacement
// by slicing the two sides independently (that would invent deletions).
export function previewDelta({ oldValue, newValue }: GitVersions) {
  const adding = newValue.length > oldValue.length;
  const [base, full] = adding ? [oldValue, newValue] : [newValue, oldValue];
  if (full.length - base.length <= foldLimit || (base && !base.endsWith("\n")) || !full.startsWith(base)) return null;
  let count = 0;
  let cut = 0;
  for (let i = base.length; i < full.length;) {
    const end = full.indexOf("\n", i);
    count++;
    if (end < 0) break;
    i = end + 1;
    if (count === 12) cut = i;
  }
  if (count <= foldLimit) return null;
  const head = full.slice(0, cut);
  return adding
    ? { oldValue, newValue: head, added: count, deleted: 0 }
    : { oldValue: head, newValue, added: 0, deleted: count };
}

// NSH returns an inclusive, zero-based range on one side. In unified mode
// opposite-side rows strictly between the two endpoints also belong to the quote.
export function diffQuote(
  filePath: string, file: GitVersions, hunks: DiffHunk[], range: DiffLineRange, layout: DiffLayout,
): HerdrReplyQuote {
  const old = file.oldValue.split(/\r?\n/);
  const next = file.newValue.split(/\r?\n/);
  const rows: string[] = [];
  let first: number | undefined;
  let last = 0;
  let isDiff = false;
  const { start, end, side } = range;
  function take(kind: " " | "-" | "+", before: number, after: number, count: number) {
    const offset = side === "old" ? before : after;
    const opposite = side === "old" ? kind === "+" : kind === "-";
    if (opposite && (layout === "split" || offset <= start || offset > end)) return;
    const from = opposite ? 0 : Math.max(0, start - offset);
    const to = opposite ? count : Math.min(count, end - offset + 1);
    for (let i = from; i < to; i++) {
      if (kind === "-") isDiff = true;
      else {
        first ??= after + i + 1;
        last = after + i + 1;
      }
      rows.push(kind + (kind === "-" ? old[before + i] : next[after + i]));
    }
  }
  let before = 0, after = 0;
  for (const h of hunks) {
    take(" ", before, after, h.oldStart - before);
    take("-", h.oldStart, h.newStart, h.oldLines);
    take("+", h.oldStart + h.oldLines, h.newStart, h.newLines);
    before = h.oldStart + h.oldLines;
    after = h.newStart + h.newLines;
  }
  take(" ", before, after, next.length - after);
  // File quotes use W2's composer preview and its guard against bare-shell fallback.
  return {
    source: "file", filePath, isDiff, startLine: first ?? start + 1, endLine: last || end + 1,
    text: (isDiff ? rows : rows.map(row => row.slice(1))).join("\n"),
  };
}
