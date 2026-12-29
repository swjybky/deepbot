import { expect, open, test } from "nsh/test";
import { parseTable, replaceCell, savedDocument } from "../ui/features/herdr/dock/herdr-document";

const fixture = () => open("./fixtures/herdr-document.tsx", { platform: "linux", width: 480, height: 600 });

test("table preserves quoted delimiters, embedded CRLF, BOM, empty fields and ragged rows", () => {
  const csv = '\uFEFFa,b\r\n"one, ""two""","three\r\nfour"\r\n5,,';
  const table = parseTable(csv, ",");
  expect(table.columns.map(c => c.title)).toEqual(["a", "b", "3"]);
  expect(table.data).toEqual([['one, "two"', "three\r\nfour"], ["5", "", ""]]);
  expect(replaceCell(csv, table.rows[2]![1]!, 'hello, "x"', ",")).toBe(csv.slice(0, -1) + '"hello, ""x""",');
  const tsv = "a\tb\n1\t2\n";
  const cell = parseTable(tsv, "\t").rows[1]![1]!;
  expect(replaceCell(tsv, cell, "3\t4", "\t")).toBe('a\tb\n1\t"3\t4"\n');
  expect(replaceCell(tsv, cell, "2", "\t")).toBe(tsv);
  expect(savedDocument("\uFEFF# old\r\n", "# new\n")).toBe("\uFEFF# new\r\n");
  expect(parseTable("a,b\n" + ",".repeat(1000), ",").limited).toBe(true);
});

test("Markdown outline scrolls to the parsed heading, source jump and mod+s return to layout", async () => {
  const app = await fixture();
  await app.waitFor("text:Welcome");
  await app.press("id:herdr-doc-outline");
  await app.press("id:herdr-doc-heading-1");
  await app.waitFor("text:Details");
  await app.press("text:跳行");
  await app.waitFor("id:herdr-files-preview");
  await app.press("id:herdr-doc-preview");
  await app.press("id:herdr-doc-edit");
  await app.waitFor("id:herdr-doc-editor");
  await app.paste("id:herdr-doc-editor", { text: "# Revised\n\n" });
  await app.keyboard.press("mod+s");
  await app.waitFor("text:saved=# Revised");
  await app.waitFor("id:herdr-doc-markdown >> text:Revised");
});

test("CSV save preserves its draft across file switches, remote TSV is read only", async () => {
  const app = await fixture();
  await app.press("text:data.csv");
  await app.waitFor("id:herdr-doc-table");
  await app.press("id:herdr-doc-edit");
  await app.waitFor("id:herdr-doc-editor");
  await app.paste("id:herdr-doc-editor", { text: "y" });
  await app.press("text:remote.tsv");
  await app.waitFor("id:herdr-doc-table");
  expect(app.shows("id:herdr-doc-edit")).toBe(false);
  await app.press("text:data.csv");
  await app.waitFor("id:herdr-doc-editor");
  await app.press("id:herdr-doc-save");
  await app.waitFor("text:saved=yName,Value");
  await app.waitFor("id:herdr-doc-table");
});

test("watcher refresh cannot overwrite an unsaved draft or bypass optimistic conflict detection", async () => {
  const app = await fixture();
  await app.press("id:herdr-doc-edit");
  await app.waitFor("id:herdr-doc-editor");
  await app.paste("id:herdr-doc-editor", { text: "# Revised\n\n" });
  await app.press("text:外部更新");
  await app.press("id:herdr-doc-save");
  await app.waitFor("text:conflict");
  expect(app.shows("id:herdr-doc-editor")).toBe(true);
  await app.press("id:herdr-doc-cancel");
  await app.waitFor("text:updated");
});

test("double click modifies one field and escapes delimiters", async () => {
  const app = await fixture();
  await app.press("text:data.csv");
  await app.waitFor("id:herdr-doc-table >> text:b");
  await app.press("id:herdr-doc-table >> text:b");
  await app.press("id:herdr-doc-table >> text:b");
  await app.waitFor("text:编辑单元格");
  await app.paste("id:herdr-doc-editor", { text: "1," });
  await app.press("id:herdr-doc-save");
  await app.waitFor("id:herdr-doc-table >> text:1,b");
});
