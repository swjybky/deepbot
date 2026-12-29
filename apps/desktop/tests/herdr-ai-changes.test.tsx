import { expect, test } from "nsh/test";
import type { HerdrChatItem } from "../ui/state/herdr";
import { aiChanges } from "../ui/features/herdr/dock/herdr-ai-changes";

function call(id: string, name: string, input: Record<string, unknown>, done = true, is_error = false): HerdrChatItem {
  return { id, kind: "tool", tool: { id, name, input, done, is_error } };
}

test("only completed writes since the latest submitted prompt count, even before the final reply", () => {
  const input = { file_path: "draft.ts", content: "before\n" };
  const result = aiChanges([
    call("prior", "Write", input), { id: "turn", kind: "user" },
    call("failed", "Write", input, true, true),
    call("pending", "Edit", { file_path: "draft.ts", new_string: "a" }, false),
    call("read", "Read", input),
    call("write", "Write", { file_path: "./src/a.ts", content: "first\r\nsecond\r\n" }),
    { id: "queued", kind: "user", queued: true },
    call("edit", "Edit", { file_path: "/repo/src/a.ts", old_string: "first\nsecond", new_string: "first\nchanged" }),
    call("edit", "Edit", { file_path: "/repo/src/a.ts", old_string: "first\nsecond", new_string: "first\nchanged" }),
  ], "/repo/");
  expect(result).toEqual({
    count: 1, added: 3, removed: 1, partial: false,
    groups: [{ label: "代码", added: 3, removed: 1,
      files: [{ path: "src/a.ts", operations: 2, added: 3, removed: 1 }] }],
  });
});

test("one tool can touch multiple files and edit one file twice, counted as a single operation per file", () => {
  const result = aiChanges([
    call("omp", "Edit", { file_path: "src/a.ts", edits: [
      { old_string: "one", new_string: "two" },
      { file_path: "tests/a.ts", old_string: "a", new_string: "b\nc" },
      { old_string: "x", new_string: "" },
    ] }),
    call("codex", "functions.apply_patch", {
      patch: "*** Begin Patch\n*** Update File: README.md\n@@\n-old\n+new\n*** Add File: dist/out.js\n+x\n+y\n*** End Patch",
    }),
  ], "/repo");
  expect(result.groups.map(g => [g.label, g.files[0]!.path, g.files[0]!.operations, g.added, g.removed])).toEqual([
    ["代码", "src/a.ts", 1, 1, 2], ["测试", "tests/a.ts", 1, 2, 1],
    ["文档", "README.md", 1, 1, 1], ["生成物", "dist/out.js", 1, 2, 0],
  ]);
  expect(result.count).toBe(4);
  expect(result.added).toBe(6);
  expect(result.removed).toBe(4);
});

test("normalize literal paths within the workspace and exclude other directories", () => {
  const paths = ["../secret", "a/../../secret", "/repo-other/file.ts", "pkg/../test/a%23.ts", "/repo/test/a%23.ts"];
  const result = aiChanges(paths.map((path, i) => call(String(i), "Write", { path, content: "a" })), "/repo");
  expect(result.count).toBe(1);
  expect(result.groups[0]!.files).toEqual([{ path: "test/a%23.ts", operations: 2, added: 2, removed: 0 }]);
  expect(aiChanges([call("a", "Write", { path: "D:\\repo\\LICENSE", content: "a" })], "D:\\repo").groups[0]!.label).toBe("文档");
});

test("a truncated tool record flags partial counts and a new turn clears them", () => {
  const item = call("a", "Write", { file_path: "pnpm-lock.yaml", content: "a".repeat(4000) + "\n…" });
  expect(aiChanges([item], "/repo").partial).toBe(true);
  expect(aiChanges([item], "/repo").added).toBe(1);
  expect(aiChanges([item, { id: "next", kind: "user" }], "/repo").count).toBe(0);
});

test("retain empty files and path-only deletions without counting fabricated lines", () => {
  const result = aiChanges([
    call("write", "Write", { path: "empty.ts", content: "" }),
    call("remove", "apply_patch", { patch: "*** Begin Patch\n*** Delete File: old.md\n*** End Patch" }),
  ], "/repo");
  expect(result.groups.map(g => g.files[0]!.path)).toEqual(["empty.ts", "old.md"]);
  expect(result.partial).toBe(true);
  expect(result.added + result.removed).toBe(0);
});
