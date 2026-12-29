import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { build } from "esbuild";
import { MiniExpressApp } from "../src/shims/express.ts";

// Use the bridge's remote-host shim and extensionless Alma imports.
const src = path.resolve(import.meta.dirname, "../src");
const bundle = await build({
  entryPoints: [path.join(src, "workspace-routes.ts")],
  bundle: true, write: false, platform: "node", format: "esm",
  plugins: [{ name: "alma-remote", setup(b) {
    b.onResolve({ filter: /^\.\/remote\/remoteHostService$/ }, () => ({ path: path.join(src, "stubs/alma-stubs.ts") }));
  } }],
});
const { registerWorkspaceDockRoutes } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0]!.contents).toString("base64"));

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "herdr-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, "project");
  mkdirSync(cwd);
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env,
    HOME: dir, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Review", GIT_AUTHOR_EMAIL: "review@example.invalid",
    GIT_COMMITTER_NAME: "Review", GIT_COMMITTER_EMAIL: "review@example.invalid",
  };

  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 10_000 }).trim();
  const file = (name: string) => path.join(cwd, name);
  const write = (name: string, value: string | Buffer) => writeFileSync(file(name), value);
  const read = (name: string) => readFileSync(file(name), "utf8");
  const app = new MiniExpressApp();
  registerWorkspaceDockRoutes(app, () => [cwd]);
  const api = "/api/herdr/workspace/git/";
  const get = (route: string, args: Record<string, string> = {}) =>
    ok(app.callJson("GET", api + route, undefined, { cwd, ...args }));
  const request = (action: string, args: Record<string, unknown> = {}) => app.callJson("POST", api + action, { cwd, ...args });
  const post = (action: string, args?: Record<string, unknown>) => ok(request(action, args));
  async function ok(response: ReturnType<typeof request>) {
    const { status, body } = await response;
    assert.equal(status, 200, String(body.error));
    return body;
  }
  function base() {
    git("init", "-q", "-b", "main");
    write("a.ts", "base\n");
    git("add", "a.ts");
    git("commit", "-qm", "base");
  }
  return { base, git, write, read, file, get, post, request, app, api, cwd, dir };
}

test("init preserves ignore entries, status, staging on unborn HEAD and staged vs working versions", async t => {
  const { read, write, get, post } = fixture(t);
  assert.equal((await get("status")).isGitRepo, false);
  write(".gitignore", "custom\n");
  await post("init");
  assert.match(read(".gitignore"), /^custom\n[^]*node_modules/);
  const name = "新 文件.ts";
  const paths = [name];
  write(name, "one\n");
  assert.equal((await get("file-versions", { path: name })).oldValue, "");
  await post("stage", { paths });
  assert.equal((await get("file-versions", { path: name, staged: "1" })).newValue, "one\n");
  await post("unstage", { paths });
  assert.deepEqual((await get("status")).staged, []);
  assert.deepEqual((await get("log")).commits, []);
  await post("stage-all");
  await post("commit", { message: "first" });
  write(name, "one\ntwo\n");
  await post("stage", { paths });
  write(name, "one\ntwo\nthree\n");
  assert.deepEqual(await get("file-versions", { path: name }), { oldValue: "one\ntwo\n", newValue: read(name) });
  assert.deepEqual(await get("file-versions", { path: name, staged: "1" }), { oldValue: "one\n", newValue: "one\ntwo\n" });
  assert.equal((await get("file-versions", { path: name, combined: "1" })).oldValue, "one\n");
  assert.match(String((await get("diff", { path: name })).diff), /\+three/);
  assert.deepEqual(await get("diff-stats"), { filesChanged: 1, additions: 2, deletions: 0 });
  await post("discard", { paths });
  assert.equal(read(name), "one\ntwo\n");
  await post("unstage-all");
  await post("discard-all");
  assert.equal(read(name), "one\n");
});

test("history paginates, handles initial, renamed and deleted files, binary and 2 MiB cap on both sides", async t => {
  const { base, get, post, file, write, git } = fixture(t);
  base();
  const first = git("rev-parse", "HEAD");
  assert.deepEqual(await get("file-versions", { path: "a.ts", hash: first }), { oldValue: "", newValue: "base\n" });
  git("mv", "a.ts", "b.ts");
  write("image", Buffer.from([1, 0, 2]));
  write("huge", Buffer.alloc(2 * 1024 ** 2 + 1, 65));
  assert.equal((await get("file-versions", { path: "huge" })).tooLarge, true);
  assert.equal((await get("file-versions", { path: "image" })).binary, true);
  await post("stage-all");
  await post("commit", { message: "second" });
  const hash = git("rev-parse", "HEAD");
  const { commits } = await get("log", { limit: "1", skip: "1" });
  assert.deepEqual((commits as { hash: string }[]).map(c => c.hash), [first]);
  const { commit } = await get("commit-detail", { hash });
  assert.deepEqual((commit as { files: unknown[] }).files[0], { originalPath: "a.ts", path: "b.ts", additions: 0, deletions: 0 });
  assert.equal((await get("file-versions", { path: "b.ts", originalPath: "a.ts", hash })).oldValue, "base\n");
  write("huge", "small");
  assert.equal((await get("file-versions", { path: "huge" })).tooLarge, true);
  rmSync(file("b.ts"));
  assert.deepEqual(await get("file-versions", { path: "b.ts" }), { oldValue: "base\n", newValue: "" });
  await post("stage", { paths: ["b.ts"] });
  assert.deepEqual(await get("file-versions", { path: "b.ts", staged: "1" }), { oldValue: "base\n", newValue: "" });
});

test("50-file commit returns numstat only, unaffected by newer working-tree edits", async t => {
  const { base, git, get, write } = fixture(t);
  base();
  for (let n = 0; n < 50; n++) write(`file${n}.ts`, "a\nb\n");
  git("add", "-A");
  git("commit", "-qm", "many files");
  const hash = git("rev-parse", "HEAD");
  write("file0.ts", "edited");
  const { commit } = await get("commit-detail", { hash });
  const detail = commit as { files: unknown[]; stats: unknown };
  assert.equal(detail.files.length, 50);
  assert.deepEqual(detail.stats, { filesChanged: 50, additions: 100, deletions: 0 });
  assert.equal("diff" in detail, false);
  assert.equal((await get("file-versions", { path: "file0.ts", hash })).newValue, "a\nb\n");
});

test("literal discard never expands pathspecs or removes directories, ignored files, symlinks or siblings", async t => {
  const { base, file, write, read, request, post, cwd, dir, app, api } = fixture(t);
  base();
  write("*.ts", "wild");
  write("a.ts", "changed");
  write("other.ts", "other");
  write(".gitignore", "ignore\n");
  write("ignore", "ignored");
  mkdirSync(file("folder"));
  write("folder/child", "saved");
  symlinkSync(dir, file("link"));
  assert.equal((await request("discard", { paths: ["*.ts"], untracked: false })).status, 409);
  await post("discard", { paths: ["*.ts"], untracked: true });
  assert.equal(existsSync(file("*.ts")), false);
  assert.equal(read("a.ts"), "changed");
  assert.equal(read("other.ts"), "other");
  for (const unsafe of ["folder", "ignore", ".", "../sibling", "link", "link/project/a.ts", ".git/config", ":(glob)*"]) {
    assert.notEqual((await request("discard", { paths: [unsafe] })).status, 200, unsafe);
  }
  assert.equal(read("folder/child"), "saved");
  assert.equal((await request("stage-all", { cwd: dir })).status, 403);
  assert.equal((await request("branch-create", { name: "--help" })).status, 400);
  for (const [route, query] of [["file-versions", { path: "link/project/a.ts" }], ["commit-detail", { hash: "--help" }]] as const) {
    assert.notEqual((await app.callJson("GET", api + route, undefined, { cwd, ...query })).status, 200);
  }
});

test("branch management, stash including untracked files and sync against an isolated local bare repository", async t => {
  const { base, file, write, git, get, post, request, dir } = fixture(t);
  base();
  assert.equal((await get("worktrees")).worktrees instanceof Array, true);
  await post("branch-create", { name: "review" });
  assert.equal((await get("status")).branch, "review");
  write("extra", "new");
  await post("stash-push", { message: "notes" });
  assert.equal(existsSync(file("extra")), false);
  assert.match(JSON.stringify((await get("stashes")).stashes), /notes/);
  assert.equal((await request("stash-drop", { index: 0, message: "obsolete" })).status, 409);
  await post("stash-pop", { index: 0 });
  assert.ok(existsSync(file("extra")));
  await post("stash-push");
  await post("stash-drop", { index: 0 });
  assert.deepEqual((await get("stashes")).stashes, []);
  const bare = path.join(dir, "origin.git");
  git("init", "-q", "--bare", bare);
  git("remote", "add", "origin", bare);
  await post("push");
  assert.equal((await get("status")).upstream, "origin/review");
  await post("checkout", { name: "main" });
  await post("branch-delete", { name: "review" });
  await post("fetch");
  assert.match(JSON.stringify((await get("branches")).branches), /origin\/review/);
  await post("checkout", { name: "origin/review" });
  write("extra", "ahead");
  git("add", "extra");
  git("commit", "-qm", "ahead");
  assert.equal((await get("status")).ahead, 1);
  await post("push");
  const next = git("rev-parse", "HEAD");
  git("switch", "-q", "main");
  git("branch", "-f", "review", "main");
  await post("checkout", { name: "review" });
  assert.equal((await get("status")).behind, 1);
  await post("pull");
  assert.equal(git("rev-parse", "HEAD"), next);
});

test("rebase conflict status, abort, choose theirs and continue without interactive editor", async t => {
  const { base, git, write, get, post, read } = fixture(t);
  base();
  git("switch", "-qc", "review");
  write("a.ts", "review\n");
  git("commit", "-qam", "review");
  git("switch", "-q", "main");
  write("a.ts", "main\n");
  git("commit", "-qam", "main");
  git("switch", "-q", "review");
  await post("rebase", { onto: "main" });
  assert.equal((await get("status")).rebasing, true);
  assert.match(JSON.stringify((await get("conflicts")).conflicts), /a\.ts/);
  assert.equal((await get("file-versions", { path: "a.ts" })).oldValue, "main\n");
  await post("rebase-abort");
  assert.equal((await get("status")).rebasing, false);
  await post("rebase", { onto: "main" });
  await post("conflict-resolve", { path: "a.ts", side: "theirs" });
  assert.equal(read("a.ts"), "review\n");
  assert.deepEqual((await get("status")).conflicted, []);
  await post("rebase-continue");
  assert.equal((await get("status")).rebasing, false);
  assert.equal(git("rev-parse", "HEAD^"), git("rev-parse", "main"));
});
