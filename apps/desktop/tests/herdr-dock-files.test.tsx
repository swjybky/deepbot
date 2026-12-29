import { expect, open, test } from "nsh/test";
import { codeQuote, codeReference, formatHerdrPrompt, lineBadge, quotePreview, selectedLines } from "../ui/features/herdr/dock/herdr-file-ref";
import {
  absolutePath, ancestors, basename, dropPath, filterTree, highlight, indexTree,
  joinPath, parentDir, remapPath, validName,
} from "../ui/features/herdr/dock/herdr-files";

test("tree includes unopened descendants, empty folders and same names under different parents", () => {
  const index = indexTree([
    { path: "src/lib/main.ts", name: "main.ts", type: "file" },
    { path: "src/lib", name: "lib", type: "directory" },
    { path: "src", name: "src", type: "directory" },
    { path: "src/main.ts", name: "main.ts", type: "file" },
    { path: "empty", name: "empty", type: "directory" },
  ]);
  expect(index.items.map(i => i.id)).toEqual(["src", "empty"]);
  expect(index.items[1]!.children).toEqual([]);
  expect(index.dirs).toEqual(["src/lib", "src", "empty"]);
  expect(filterTree(index, "  MAIN src ").items.map(i => i.id)).toEqual(["src/main.ts", "src/lib/main.ts"]);
  expect(filterTree(index, "src none").items).toEqual([]);
  expect(filterTree(index, "").items).toBe(index.items);
  expect(ancestors("src/lib/main.ts")).toEqual(["src", "src/lib"]);
  expect(ancestors("main.ts")).toEqual([]);
});

test("large tree keeps all nodes and limits only search results to 500", () => {
  const index = indexTree(Array.from({ length: 4000 }, (_, i) => ({ name: String(i), path: String(i), type: "file" })));
  expect(index.items).toHaveLength(4000);
  expect(filterTree(index, "1").items).toHaveLength(500);
  expect(filterTree(index, "1").limited).toBe(true);
  expect(filterTree(index, "3999").items[0]!.id).toBe("3999");
  expect(highlight("abcABC.ts", ["ab", "bc"])).toEqual([{ text: "abcABC", hit: true }, { text: ".ts", hit: false }]);
});

test("rename and removal update only the exact target and its children", () => {
  expect(remapPath("src/one/a.ts", "src/one", "two")).toBe("two/a.ts");
  expect(remapPath("src/one2/a.ts", "src/one", null)).toBe("src/one2/a.ts");
  expect(remapPath("src/one/a.ts", "src/one", null)).toBe(null);
  expect(remapPath("src", "src", "lib")).toBe("lib");
  expect(remapPath(null, "src", "lib")).toBe(null);
});

test("names, path clipboard and dropped URLs preserve Unicode and reject traversal or remote URLs", () => {
  for (const name of ["", " ", "..", ".", "../a", "a/b", "a\\b", "a\n"]) expect(validName(name)).toBe(false);
  expect(validName(".笔记 1")).toBe(true);
  expect(parentDir("x")).toBe("");
  expect(basename("docs/笔记")).toBe("笔记");
  expect(joinPath("", "x")).toBe("x");
  expect(absolutePath("/tmp/", "docs/a")).toBe("/tmp/docs/a");
  expect(absolutePath("D:\\project", "docs/a")).toBe("D:\\project\\docs\\a");
  expect(dropPath("file:///tmp/a%20b")).toBe("/tmp/a b");
  expect(dropPath("file:///C:/docs/a")).toBe("C:/docs/a");
  expect(() => dropPath("file://untrusted/path")).toThrow();
});

test("code selections use one-based inclusive lines in both directions and exclude the next line at column zero", () => {
  const anchor = { line: 9, column: 4 };
  expect(selectedLines({ anchor, head: anchor })).toBe(null);
  expect(selectedLines({ anchor, head: { line: 9, column: 0 } })).toEqual({ startLine: 10, endLine: 10 });
  for (const end of [{ line: 17, column: 2 }, { line: 18, column: 0 }]) {
    expect(selectedLines({ anchor, head: end })).toEqual({ startLine: 10, endLine: 18 });
    expect(selectedLines({ head: anchor, anchor: end })).toEqual({ startLine: 10, endLine: 18 });
  }
  expect(lineBadge(10, 10)).toBe("L10");
  expect(lineBadge(10, 18)).toBe("L10-L18");
});

test("quoting full lines preserves whitespace, unicode, blank lines and an unterminated final line", () => {
  const path = "src/测试.ts";
  const text = "skip\r\n  a🚀\r\n\r\nb\r\nlast";
  const span = { startLine: 2, endLine: 5 };
  const quote = codeQuote(path, text, span);
  expect(quote.text).toBe("  a🚀\n\nb\nlast");
  expect(formatHerdrPrompt("  解释  ", quote, [], [])).toBe(
    ">   a🚀\n> \n> b\n> last\n>\n> — src/测试.ts:2-5\n\n解释"
  );
  const blank = codeQuote(path, text, { startLine: 3, endLine: 3 });
  expect(formatHerdrPrompt("", blank, [], [])).toBe("> \n>\n> — src/测试.ts:3");
});

test("compact previews do not shorten the outgoing code or inline reference contents", () => {
  const code = ["x".repeat(1000), "b", "c", "d", "e", "f"].join("\n");
  const quote = codeQuote("src/demo.ts", code, { startLine: 1, endLine: 6 });
  const preview = quotePreview(quote.text);
  expect(preview.lines).toHaveLength(4);
  expect(preview.lines[0]!.length < 300).toBe(true);
  expect(preview.remaining).toBe(2);
  const refs = [
    codeReference("src/demo.ts", { startLine: 10, endLine: 18 }),
    codeReference("src/demo.ts", { startLine: 25, endLine: 25 }),
  ];
  expect(refs.map(r => r.label)).toEqual(["demo.ts L10-L18", "demo.ts L25"]);
  expect(refs[0]!.id === refs[1]!.id).toBe(false);
  expect(formatHerdrPrompt("explain", quote, refs, ["file.png"])).toBe(
    "> " + code.replaceAll("\n", "\n> ") + "\n>\n> — src/demo.ts:1-6\n\nexplain\n\n@src/demo.ts#L10-L18\n@src/demo.ts#L25\n\nfile.png"
  );
  expect(formatHerdrPrompt("", null, [{ id: "all", path: "README", kind: "file", label: "README" }], [])).toBe("@README");
  expect(formatHerdrPrompt("yes", { text: "chat\nquote" }, [], [])).toBe("> chat\n> quote\n\nyes");
});

test("code viewer searches natively, validates regex, steps through matches and jumps to a line", async () => {
  const app = await open("./fixtures/herdr-code-viewer.tsx", { platform: "linux", width: 480, height: 600 });
  const input = "id:herdr-code-input";
  await app.press("id:herdr-files-find");
  await app.type(input, "ITEM1");
  await app.waitFor("text:0 / 62");
  await app.press("id:herdr-code-case");
  await app.waitFor("text:0 / 0");
  await app.press("id:herdr-code-case");
  await app.press("id:herdr-code-word");
  await app.waitFor("text:0 / 1");
  await app.press("id:herdr-code-regex");
  await app.type(input, "[");
  await app.waitFor("text:正则无效");
  await app.type(input, "0-2]");
  await app.waitFor("text:0 / 3");
  await app.press("id:herdr-files-next");
  await app.waitFor("text:1 / 3");
  await app.press("id:herdr-files-prev");
  await app.waitFor("text:3 / 3");
  await app.press("id:herdr-files-find-close");
  await app.press("id:herdr-code-jump");
  await app.type(input, "120");
  await app.press("id:herdr-code-go");
  await app.waitFor("id:herdr-files-preview >> text:120");
  expect(app.shows("id:herdr-code-input")).toBe(false);
  await app.press("id:herdr-files-find");
  await app.press("id:herdr-files-next");
  await app.waitFor("id:herdr-files-preview >> text:10");
  await app.press("id:herdr-files-find-close");
  await app.press("id:herdr-files-preview >> text:10");
  await app.waitFor("id:herdr-selection >> text:L10");
  await app.press("id:herdr-code-wrap");
  await app.waitFor("label:取消折行 (Alt+Z)");
});
