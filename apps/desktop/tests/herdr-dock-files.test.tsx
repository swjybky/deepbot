import { expect, test } from "nsh/test";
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
