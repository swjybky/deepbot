import { expect, test } from "nsh/test";
import { diffNotice, diffQuote, previewDelta } from "../ui/features/herdr/dock/herdr-diff";
import { codeReference, formatHerdrPrompt } from "../ui/features/herdr/dock/herdr-file-ref";

const file = { oldValue: "heading\r\nold\r\ntail\r\n", newValue: "heading\nnew\n++value\ntail\n" };
const hunks = [{ index: 0, file: 0, oldStart: 1, oldLines: 1, newStart: 1, newLines: 2 }];
const path = "src/a.ts";

test("new and context selections preserve source plus signs and use new line numbers", () => {
  const quote = diffQuote(path, file, hunks, { side: "new", start: 1, end: 3 }, "unified");
  expect(quote.text).toBe("new\n++value\ntail");
  expect(quote.isDiff).toBe(false);
  const ref = codeReference(path, { startLine: 2, endLine: 4 });
  expect(formatHerdrPrompt("review", quote, [ref], [])).toBe(
    "> new\n> ++value\n> tail\n>\n> — src/a.ts:2-4\n\nreview\n\n@src/a.ts#L2-L4");
  const context = diffQuote(path, file, hunks, { side: "old", start: 2, end: 2 }, "split");
  expect(context.startLine).toBe(4);
  expect(context.text).toBe("tail");
});

test("unified selections crossing deleted rows preserve +/- while split stays on the selected side", () => {
  const range = { side: "new", start: 0, end: 2 } as const;
  const quote = diffQuote(path, file, hunks, range, "unified");
  expect(quote.isDiff).toBe(true);
  expect(quote.text).toBe(" heading\n-old\n+new\n+++value");
  expect(diffQuote(path, file, hunks, range, "split").text).toBe("heading\nnew\n++value");
  expect(diffQuote(path, file, hunks, { side: "old", start: 1, end: 2 }, "unified").text)
    .toBe("-old\n+new\n+++value\n tail");
});

test("single deleted lines keep the old position and prefix in the prompt", () => {
  const quote = diffQuote(path, file, hunks, { side: "old", start: 1, end: 1 }, "unified");
  expect(formatHerdrPrompt("", quote, [], [])).toBe("> -old\n>\n> — src/a.ts:2");
});

test("binary and oversized versions show specific fallback before empty comparison", () => {
  const empty = { oldValue: "", newValue: "" };
  expect(diffNotice({ ...empty, binary: true })).toContain("二进制");
  expect(diffNotice({ ...empty, tooLarge: true })).toContain("2 MB");
  expect(diffNotice(empty)).toContain("没有文本差异");
  expect(diffNotice(file)).toBe("");
});

test("large diff protection counts the final unterminated line, preserves exact context and skips ambiguous replacements", () => {
  const oldValue = "export const base = true;\n";
  const newValue = oldValue + "x\n".repeat(2000);
  expect(previewDelta({ oldValue, newValue })).toBe(null);
  const preview = previewDelta({ oldValue, newValue: newValue + "tail" })!;
  expect(preview.added).toBe(2001);
  expect(preview.newValue).toBe(oldValue + "x\n".repeat(12));
  expect(previewDelta({ oldValue: newValue, newValue: "" })!.deleted).toBe(2001);
  expect(previewDelta({ oldValue: "other\n", newValue })).toBe(null);
});
