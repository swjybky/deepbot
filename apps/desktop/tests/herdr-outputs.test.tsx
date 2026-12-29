import { expect, test } from "nsh/test";
import type { HerdrChatItem } from "../ui/state/herdr";
import { formatHerdrPrompt } from "../ui/features/herdr/dock/herdr-file-ref";
import { collectOutputs, fileEvents, filterOutputs, outputPreview, outputReference, outputType } from "../ui/features/herdr/dock/herdr-outputs";
import { subagents } from "../ui/features/herdr/dock/herdr-subagents";

function tool(id: string, input: Record<string, unknown>, name = "Write", result = ""): HerdrChatItem {
  return { id, time: "2026-01-01T00:00:0" + id + "Z", kind: "tool", tool: { id, name, done: true, input, result } };
}

test("readable outputs exclude source, project metadata and hidden files", () => {
  expect(["摘要.MD", "report.pdf", "index.htm", "cat.WEBP", "flow.svg", "data.csv", "data.json", "podcast.mp3"].map(outputType))
    .toEqual(["文档", "文档", "网页", "图片", "图表", "数据", "数据", "音视频"]);
  expect(["a.tsx", "main.py", "app.rs", "deploy.yaml", "index.css", "package.json", "tsconfig.build.json", ".env",
    ".vscode/launch.json", "app.config.json", "vendor/help.md", "CMakeLists.txt", "requirements.txt"].filter(outputType)).toEqual([]);
});

test("all turns are ordered by time, repeated paths collapse, reads and unsuccessful writes stay out", () => {
  const items = [
    tool("3", { path: "/repo/x/../report.md" }, "Edit"),
    { id: "turn", kind: "user" } as HerdrChatItem,
    tool("1", { path: "./report.md" }), tool("2", { path: "report.html" }),
    tool("4", { path: "info.pdf" }, "Read"), tool("5", { path: "../escape.md" }),
    tool("6", { path: "/repo-other/secret.png" }), tool("7", { path: "broken.md" }), tool("8", { path: "draft.md" }),
  ];
  items[7]!.tool!.is_error = true;
  items[8]!.tool!.done = false;
  const files = collectOutputs(items, "/repo", []);
  expect(files.map(file => file.path)).toEqual(["report.md", "report.html"]);
  expect(filterOutputs(files, "网页").map(file => file.path)).toEqual(["report.html"]);
});

test("patch deletions and moves supersede writes, generated paths and multi-edits do not need diff content", () => {
  const files = collectOutputs([
    tool("1", { edits: [{ path: "old.md" }, { path: "a.csv" }] }, "MultiEdit"),
    tool("2", { patch: "*** Delete File: old.md\n*** Update File: a.csv\n*** Move to: b.csv\n*** Add File: demo.ts" }, "functions.apply_patch"),
    tool("3", { output_path: "chart.svg" }, "render_chart"),
  ], "/repo", []);
  expect(files.map(file => file.path)).toEqual(["chart.svg", "b.csv"]);
});

test("agent receipts and writes from loaded detail pages share paths with the parent and filter by call", () => {
  const items = [tool("1", {}, "Agent", '{"outputs":["a.pdf","app.js","../hidden.md"]}'),
    tool("3", {}, "Task", "[网页](demo.html)"), tool("4", { path: "a.pdf" }, "Edit")];
  const details = new Map([["1", fileEvents([tool("2", { path: "summary.md" })])]]);
  const files = collectOutputs(items, "/repo", subagents(items), details);
  expect(files.map(file => file.path)).toEqual(["a.pdf", "demo.html", "summary.md"]);
  expect(filterOutputs(files, "全部", "1").map(file => file.path)).toEqual(["a.pdf", "summary.md"]);
  expect(filterOutputs(files, "网页", "1")).toEqual([]);
});

test("local HTML uses workspace preview, other files and remote HTML use Files, references reach the prompt", () => {
  expect(outputPreview("docs/a.html", false)).toEqual({ kind: "openBrowser", url: "docs/a.html", label: "a.html", newTab: true, preview: true });
  expect(outputPreview("docs/a.html", true).kind).toBe("openFile");
  expect(outputPreview("a.md", false)).toEqual({ kind: "openFile", path: "a.md", collapseTree: true });
  expect(formatHerdrPrompt("审阅", null, [outputReference("docs/周报.md")], [])).toBe("审阅\n\n@docs/周报.md");
});
