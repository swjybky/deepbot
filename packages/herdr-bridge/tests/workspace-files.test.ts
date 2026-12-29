import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildDirectoryZip } from "../../agent/src/runtime/zip-archive.ts";
import { MiniExpressApp } from "../src/shims/express.ts";
import { registerWorkspaceFileRoutes, revealCommand } from "../src/workspace-files.ts";
import { handleWorkspaceWatch } from "../src/workspace-watch.ts";

async function workspace(t: TestContext) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "deepbot-workspace-"));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const cwd = path.join(parent, "project");
  await fs.mkdir(cwd);
  const roots = () => [cwd];
  const app = new MiniExpressApp();
  registerWorkspaceFileRoutes(app, roots);
  const api = "/api/herdr/workspace/";
  const get = (route: string, query: Record<string, string> = {}) =>
    app.callJson("GET", api + route, undefined, { cwd, ...query });
  const post = (action: string, rel: string, extra: Record<string, unknown> = {}) =>
    app.callJson("POST", api + "file/" + action, { cwd, path: rel, ...extra });
  const tree = async (query: Record<string, string> = {}) => {
    const { status, body } = await get("tree", query);
    assert.equal(status, 200, String(body.error));
    return (body.entries as { path: string }[]).map((item) => item.path);
  };
  return { cwd, parent, roots, get, post, tree };
}

test("tree traverses unopened folders, filters ignored paths, sorts naturally, and supports refresh and limits", async (t) => {
  const { cwd, tree, get } = await workspace(t);
  await fs.mkdir(path.join(cwd, "src"));
  await fs.mkdir(path.join(cwd, "node_modules"));
  await fs.mkdir(path.join(cwd, ".git"));
  for (const name of ["2.md", "10.md", ".hidden", "src/代码.ts", "node_modules/ignored"]) {
    await fs.writeFile(path.join(cwd, name), "");
  }
  assert.deepEqual(await tree(), ["src", "2.md", "10.md", "src/代码.ts"]);
  assert.deepEqual(await tree({ hidden: "1" }), ["src", ".hidden", "2.md", "10.md", "src/代码.ts"]);
  assert.deepEqual((await get("files", { sub: "src" })).body.entries, [{ path: "src/代码.ts", name: "代码.ts", type: "file" }]);
  const limited = (await get("tree", { maxEntries: "2" })).body;
  assert.equal((limited.entries as unknown[]).length, 2);
  assert.equal(limited.truncated, true);
  await fs.writeFile(path.join(cwd, "new"), "");
  assert.ok((await tree({ refresh: "1" })).includes("new"));
});

test("file operations round trip without overwriting existing files or losing nested data", async (t) => {
  const { cwd, tree, get, post } = await workspace(t);
  assert.deepEqual(await tree(), []);
  assert.equal((await post("mkdir", "src")).status, 200);
  assert.equal((await post("create", "src/测试.ts")).status, 200);
  assert.deepEqual(await tree(), ["src", "src/测试.ts"]);
  await fs.writeFile(path.join(cwd, "src/测试.ts"), "hello");
  assert.equal((await post("create", "src/测试.ts")).status, 409);
  assert.equal((await post("rename", "src/测试.ts", { target: "src/ok.ts" })).status, 200);
  assert.equal((await post("copy", "src", { target: "src/copy" })).status, 400);
  assert.equal((await post("copy", "src", { target: "copy" })).status, 200);
  assert.equal((await post("move", "copy/ok.ts", { target: "src/ok.ts" })).status, 409);
  assert.equal((await post("move", "copy/ok.ts", { target: "new.ts" })).status, 200);
  assert.equal((await post("delete", "src")).status, 200);
  assert.deepEqual(await tree(), ["copy", "new.ts"]);
  assert.equal((await get("file", { path: "new.ts" })).body.content, "hello");
});

test("unknown roots, traversal, symlinks, and attempts to delete the workspace are denied", async (t) => {
  const { parent, cwd, tree, post, get } = await workspace(t);
  const outside = path.join(parent, "outside");
  await fs.writeFile(outside, "unchanged");
  await fs.symlink(parent, path.join(cwd, "link"), "dir");
  await fs.symlink(cwd, path.join(cwd, "self"), "dir");
  await fs.symlink(path.join(parent, "missing"), path.join(cwd, "dangling"));
  assert.deepEqual(await tree(), []);
  assert.equal((await get("tree", { cwd: parent })).status, 403);
  assert.equal((await post("delete", "outside", { cwd: parent })).status, 403);
  assert.equal((await get("file", { path: "link/outside" })).status, 403);
  assert.equal((await post("create", "link/new")).status, 403);
  assert.equal((await post("create", "dangling")).status, 403);
  assert.equal((await post("rename", "test", { target: "../outside" })).status, 403);
  for (const rel of ["", ".", "..", "../outside", "src/..", "self", "link/outside", outside, "a\\b", "D:/file"]) {
    assert.equal((await post("delete", rel)).status, 403);
  }
  assert.equal(await fs.readFile(outside, "utf8"), "unchanged");
});

test("drag import preflights folders, rejects nested links, oversize and over-count batches", async (t) => {
  const { parent, cwd, post, tree } = await workspace(t);
  const source = path.join(parent, "folder");
  await fs.mkdir(source);
  await fs.writeFile(path.join(source, "doc.md"), "hello");
  const upload = (sources = [source]) => post("upload", "", { sources });
  await fs.symlink(cwd, path.join(source, "link"), "dir");
  assert.equal((await upload()).status, 403);
  await fs.unlink(path.join(source, "link"));
  await fs.writeFile(path.join(source, "big"), "");
  await fs.truncate(path.join(source, "big"), 100 * 1024 ** 2 + 1);
  assert.equal((await upload()).status, 413);
  await fs.unlink(path.join(source, "big"));
  assert.notEqual((await upload(Array(2001).fill(source))).status, 200);
  assert.deepEqual(await tree(), []);
  assert.equal((await upload()).status, 200);
  assert.deepEqual(await tree(), ["folder", "folder/doc.md"]);
  assert.equal((await upload()).status, 409);
});

test("previews signal binary and large files, and only explicit force reads up to 5 MiB", async (t) => {
  const { cwd, get } = await workspace(t);
  await fs.writeFile(path.join(cwd, "bin"), Buffer.from([0, 1]));
  const binary = (await get("file", { path: "bin" })).body;
  assert.equal(binary.binary, true);
  assert.equal(binary.content, "");
  await fs.writeFile(path.join(cwd, "code"), "a".repeat(6 * 1024 ** 2));
  const info = (await get("file", { path: "code" })).body;
  assert.equal(info.tooLarge, true);
  assert.equal(info.content, "");
  const forced = (await get("file", { path: "code", maxBytes: "99999999" })).body;
  assert.equal((forced.content as string).length, 5 * 1024 ** 2);
  assert.equal(forced.truncated, true);
});

test("system reveal only uses the file manager and separate arguments", () => {
  const name = "/tmp/文档 & test.sh";
  const [program, args] = revealCommand(name, false, "linux");
  assert.equal(program, "gdbus");
  assert.ok(args.includes("org.freedesktop.FileManager1.ShowItems"));
  assert.deepEqual(JSON.parse(args.at(-2)!), ["file:///tmp/%E6%96%87%E6%A1%A3%20&%20test.sh"]);
  assert.deepEqual(revealCommand(name, true, "linux"), ["gio", ["open", name]]);
  assert.deepEqual(revealCommand(name, false, "darwin"), ["open", ["-R", name]]);
  assert.deepEqual(revealCommand(name, false, "win32"), ["explorer.exe", ["/select,", name]]);
});

class Socket extends EventEmitter {
  readyState = 1;
  events: { type: string; path?: string }[] = [];
  send(data: string) { this.events.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.emit("close"); }
}

test("watch coalesces nested writes, ignores dependencies, rechecks removals and releases listeners", async (t) => {
  const { cwd, roots, tree } = await workspace(t);
  const socket = new Socket();
  const file = path.join(cwd, "src", "index.ts");
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, "before");
  await fs.mkdir(path.join(cwd, "node_modules"));
  const url = new URL("ws://localhost/ws/herdr/workspace");
  url.searchParams.set("cwd", cwd);
  const denied = new Socket();
  await handleWorkspaceWatch(denied, url, () => []);
  assert.equal(denied.events[0]?.type, "error");
  assert.equal(denied.readyState, 3);
  try {
    await handleWorkspaceWatch(socket, url, roots);
    assert.deepEqual(socket.events.shift(), { type: "ready" });
    await fs.writeFile(path.join(cwd, "node_modules", "ignored"), "");
    for (let i = 0; i < 4; i++) await fs.writeFile(file, String(i));
    await delay(300);
    assert.deepEqual(socket.events.splice(0), [{ type: "file_change", path: "src/index.ts" }]);
    assert.deepEqual(await tree(), ["src", "src/index.ts"]);
    await fs.unlink(file);
    await delay(250);
    assert.deepEqual(socket.events, []);
    await delay(500);
    assert.deepEqual(socket.events.splice(0), [{ type: "tree_dirty" }]);
    assert.deepEqual(await tree(), ["src"]);
  } finally {
    socket.close();
  }
  await fs.writeFile(file, "again");
  await delay(250);
  assert.deepEqual(socket.events, []);
});

test("search matches lines in unopened folders and skips binary, oversize, symlinks and ignored directories", async (t) => {
  const { cwd, parent, get } = await workspace(t);
  for (const dir of ["src", "dist", ".git", "node_modules"]) {
    await fs.mkdir(path.join(cwd, dir));
    await fs.writeFile(path.join(cwd, dir, "例.ts"), "cat\r\nCat cats\nscat\n猫cat\ncat.");
  }
  await fs.writeFile(path.join(cwd, "binary"), "cat".padEnd(9000) + "\0");
  await fs.writeFile(path.join(cwd, "invalidUtf8"), Buffer.from([99, 97, 116, 255]));
  await fs.writeFile(path.join(cwd, "large"), "cat".padEnd(1024 * 1024 + 1));
  await fs.writeFile(path.join(parent, "outside"), "cat");
  await fs.symlink(path.join(parent, "outside"), path.join(cwd, "alias"));
  assert.equal((await get("search", { cwd: parent, q: "cat" })).status, 403);
  const matches = async (query: Record<string, string>) => {
    const { status, body } = await get("search", query);
    assert.equal(status, 200);
    assert.equal(body.truncated, false);
    const hits = body.hits as { path: string; line: number }[];
    assert.ok(hits.every(hit => hit.path === "src/例.ts"));
    return hits.map(hit => hit.line);
  };
  const { body } = await get("search", { q: "cats" });
  assert.deepEqual(body.hits, [{ path: "src/例.ts", line: 2, column: 5, text: "Cat cats" }]);
  assert.deepEqual(await matches({ q: "cat" }), [1, 2, 3, 4, 5]);
  assert.deepEqual(await matches({ q: "cat", word: "1" }), [1, 2, 5]);
  assert.deepEqual(await matches({ q: "cat", case: "1", word: "1" }), [1, 5]);
  assert.deepEqual(await matches({ q: "cat." }), [5]);
  assert.deepEqual(await matches({ q: "^cat.$", regex: "1" }), [5]);
  assert.equal((await get("search", { q: "[", regex: "1" })).status, 400);
});

test("search reports truncation only on overflow and aborts runaway regexes", async (t) => {
  const { cwd, get } = await workspace(t);
  const file = path.join(cwd, "many.ts");
  await fs.writeFile(file, "line\n".repeat(2000));
  assert.equal((await get("search", { q: "line" })).body.truncated, false);
  await fs.appendFile(file, "line\n");
  const { body } = await get("search", { q: "line" });
  assert.equal(body.truncated, true);
  assert.equal((body.hits as unknown[]).length, 2000);
  await fs.writeFile(file, "a".repeat(1000) + "!");
  assert.match(String((await get("search", { q: "^(a+)+$", regex: "1" })).body.error), /超时/);
});

test("save Markdown and delimited text without clobbering concurrent edits or invalid UTF-8", async (t) => {
  const { cwd, parent, get, post } = await workspace(t);
  for (const [name, original, content] of [
    ["README.md", "# 初稿\n", "# 定稿\n"],
    ["table.csv", "name,id\r\n", 'name,id\r\n"a,b",1\r\n'],
    ["table.tsv", "name\tid", "name\tid\n甲\t2"],
  ] as const) {
    await fs.writeFile(path.join(cwd, name), original);
    assert.deepEqual((await post("save", name, { original, content })).body, { ok: true });
    assert.equal((await post("save", name, { original, content: "lost update" })).status, 409);
    assert.equal((await get("file", { path: name })).body.content, content);
  }
  const edit = { original: "", content: "x" };
  await fs.writeFile(path.join(parent, "external.md"), "");
  await fs.symlink(path.join(parent, "external.md"), path.join(cwd, "alias.md"));
  assert.equal((await post("save", "external.md", { ...edit, cwd: parent })).status, 403);
  assert.equal((await post("save", "alias.md", edit)).status, 403);
  assert.equal((await post("save", "../external.md", edit)).status, 403);
  assert.equal(await fs.readFile(path.join(parent, "external.md"), "utf8"), "");
  assert.equal((await post("save", "src.ts", edit)).status, 400);
  await fs.writeFile(path.join(cwd, "legacy.md"), Buffer.from([255]));
  assert.equal((await post("save", "legacy.md", { ...edit, original: "�" })).status, 409);
});

test("raw image and ZIP previews stay in the live workspace and never extract members", async (t) => {
  const { cwd, parent, get } = await workspace(t);
  const dir = path.join(parent, "source");
  const png = Buffer.from([137, 80, 78, 71]);
  const dataUrl = "data:image/png;base64," + png.toString("base64");
  await fs.mkdir(path.join(dir, "lib"), { recursive: true });
  await fs.writeFile(path.join(dir, "lib", "例.ts"), "export const value = 2;");
  await fs.writeFile(path.join(dir, "image.png"), png);
  await fs.writeFile(path.join(cwd, "image.png"), png);
  await buildDirectoryZip(dir, path.join(cwd, "a.zip"));
  const zip = { path: "a.zip" };
  assert.deepEqual((await get("file-raw", { path: "image.png", format: "data" })).body, { dataUrl });
  assert.equal((await get("file-raw", { ...zip, format: "data" })).status, 400);
  const { body } = await get("zip-list", zip);
  assert.deepEqual((body.entries as { path: string }[]).map(item => item.path).sort(), ["image.png", "lib/例.ts"]);
  assert.equal((await get("zip-entry", { ...zip, entry: "lib/例.ts" })).body.content, "export const value = 2;");
  assert.equal((await get("zip-entry", { ...zip, entry: "image.png" })).body.dataUrl, dataUrl);
  assert.equal((await get("zip-entry", { ...zip, entry: "../source/image.png" })).status, 400);
  assert.deepEqual((await fs.readdir(cwd)).sort(), ["a.zip", "image.png"]);
  for (const route of ["zip-list", "zip-entry", "file-raw", "pdf-page"]) {
    assert.equal((await get(route, { cwd: parent, path: "file" })).status, 403);
    assert.equal((await get(route, { path: "../file" })).status, 403);
  }
});
