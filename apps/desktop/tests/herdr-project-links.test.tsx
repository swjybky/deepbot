import { expect, test } from "nsh/test";
import { fileUrl, linkFileMentions, parseInlineFileLink, resolveFileLink } from "../ui/features/herdr/dock/herdr-links";
import { dispatchHerdrDockIntent, herdrDockFilesState, patchHerdrDockFiles } from "../ui/state/herdr-dock";

test("file links retain line ranges, normalize dot segments and distinguish sibling roots", () => {
  const resolve = (url: string) => resolveFileLink(url, "/work/repo", "/home/test");
  expect(resolve("src/../src/a.ts#L10-L20")).toEqual({ path: "src/a.ts", line: 10, endLine: 20, external: false });
  expect(resolve("file:///work/repo/a%20b.ts:10:4")).toEqual({ path: "a b.ts", line: 10, external: false });
  expect(resolve("%2e%2e/repo2/../repo-other/b.ts:10")).toEqual({ path: "/work/repo-other/b.ts", external: true, line: 10 });
  expect(resolve("src/a.ts:10-18")).toEqual({ path: "src/a.ts", line: 10, endLine: 18, external: false });
  expect(resolve("../../../tmp/file.md")).toEqual({ path: "/tmp/file.md", external: true });
  expect(resolve("~/tmp/../note.md")).toEqual({ path: "/home/test/note.md", external: true });
  expect(resolveFileLink("file:///C:/projects/app/x.ts#L9", "C:\\projects\\app", "")).toEqual({ path: "x.ts", line: 9, external: false });
  expect(fileUrl("/tmp/A #1.html")).toBe("file:///tmp/A%20%231.html");
  for (const url of ["file://server/path", "https://test.org/x.ts", "#L10", "javascript:run()", "%00.ts", "%ZZ.md"]) {
    expect(parseInlineFileLink(url)).toBeNull();
  }
});

test("links in prose leave URLs, existing Markdown, images and code blocks intact", () => {
  const already = "[a](a.ts) ![a](a.png) https://host/a.ts\n```ts\nsrc/a.ts:7\n```";
  expect(linkFileMentions(already)).toBe(already);
  expect(linkFileMentions("见 src/a.ts:7 和 `README.md`。")).toBe("见 [src/a.ts:7](src/a.ts:7) 和 [README.md](README.md)。");
  expect(linkFileMentions("@src/a.ts#L10-L20")).toBe("[@src/a.ts#L10-L20](src/a.ts#L10-L20)");
  expect(linkFileMentions("> — src/a.ts:10-18")).toBe("> — [src/a.ts:10-18](src/a.ts:10-18)");
  expect(linkFileMentions("file:///work/a.ts:10")).toBe("[file:///work/a.ts:10](file:///work/a.ts:10)");
  expect(linkFileMentions("./demo.html")).toBe("[./demo.html](./demo.html)");
});

test("same-file jumps retrigger without changing the selected file and are cleared by tree navigation", () => {
  const jump = () => dispatchHerdrDockIntent({ kind: "openFile", path: "main.ts", line: 10, endLine: 19, collapseTree: true });
  jump();
  const first = herdrDockFilesState();
  expect(first.explorerOpen).toBe(false);
  expect(first.jump?.endLine).toBe(19);
  jump();
  expect(first.jump?.id !== herdrDockFilesState().jump?.id).toBe(true);
  patchHerdrDockFiles({ selectedPath: "other.ts" });
  expect(herdrDockFilesState().jump).toBe(undefined);
});
