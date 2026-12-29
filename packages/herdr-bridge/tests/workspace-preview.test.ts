import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import { createServer, get } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { MiniExpressApp } from "../src/shims/express.ts";
import { registerWorkspacePreview } from "../src/workspace-preview.ts";

async function setup(t: TestContext) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-static-"));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const cwd = path.join(parent, "site");
  const roots = [cwd];
  await fs.mkdir(path.join(cwd, "页面"), { recursive: true });
  await fs.writeFile(path.join(cwd, "页面", "a #1.html"), '<link rel="stylesheet" href="../style.css">');
  await fs.writeFile(path.join(cwd, "style.css"), "button{color:red}");
  const app = new MiniExpressApp();
  const dispose = registerWorkspacePreview(app, () => roots);
  t.after(dispose);
  const bridge = createServer((req, res) => {
    void app.dispatch(req, res, new URL(req.url!, "http://127.0.0.1")).then(ok => {
      if (!ok) res.writeHead(404).end();
    });
  });
  const close = () => new Promise<void>(done => {
    bridge.close(() => done());
    bridge.closeAllConnections();
  });
  t.after(close);
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  const address = bridge.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const post = (file: unknown, root = cwd) => fetch(base + "/api/herdr/workspace/preview-html", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd: root, path: file }),
  });
  const launch = async (file = "页面/a #1.html", root = cwd) => {
    const res = await post(file, root);
    assert.equal(res.status, 200);
    return new URL((await res.json() as { url: string }).url);
  };
  return { parent, cwd, roots, base, post, launch, close };
}

test("preview serves encoded HTML, HEAD and relative assets on a separate origin, and stops with the bridge", async t => {
  const { cwd, base, launch, close } = await setup(t);
  const url = await launch();
  assert.equal(url.hostname, "127.0.0.1");
  assert.notEqual(url.origin, base);
  assert.equal(url.search, "");
  assert.equal((await launch()).href, url.href);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type")!, /text\/html/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("access-control-allow-origin"), null);
  assert.match(page.headers.get("content-security-policy")!, /worker-src 'none'/);
  assert.match(await page.text(), /style.css/);
  const style = new URL("../style.css?v=1", url);
  const head = await fetch(style, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "text/css");
  assert.equal(await head.text(), "");
  assert.equal(await (await fetch(style)).text(), "button{color:red}");
  await fs.writeFile(path.join(cwd, "style.css"), "body{margin:0}");
  assert.equal(await (await fetch(style)).text(), "body{margin:0}");
  await close();
  await assert.rejects(fetch(url));
});

test("preview requires an active root and an ordinary relative HTML file both at launch and after opening", async t => {
  const { parent, cwd, roots, post, launch } = await setup(t);
  await fs.writeFile(path.join(parent, "other.html"), "private");
  await fs.symlink(parent, path.join(cwd, "outside"), "dir");
  await fs.symlink(path.join(parent, "other.html"), path.join(cwd, "link.html"));
  await fs.symlink(path.join(cwd, "页面"), path.join(cwd, "self"), "dir");
  await fs.link(path.join(parent, "other.html"), path.join(cwd, "hard.html"));
  await fs.writeFile(path.join(cwd, ".hidden.html"), "private");
  await fs.mkdir(path.join(cwd, "folder.html"));
  await fs.writeFile(path.join(cwd, "big.html"), "");
  await fs.truncate(path.join(cwd, "big.html"), 32 * 1024 * 1024 + 1);
  assert.equal((await post("other.html", parent)).status, 403);
  for (const name of [null, "style.css", "", {}, "页面"]) assert.equal((await post(name)).status, 400);
  for (const name of ["/other.html", "../other.html", "a\\b.html", "a\0.html", ".hidden.html", "outside/other.html",
    "link.html", "hard.html", "self/a #1.html", "folder.html", "big.html", "页面/../link.html"]) {
    assert.equal((await post(name)).status, 403, name);
  }
  const url = await launch();
  const style = new URL("../style.css", url);
  await fs.unlink(path.join(cwd, "style.css"));
  await fs.symlink(path.join(parent, "other.html"), path.join(cwd, "style.css"));
  assert.equal((await fetch(style)).status, 404);
  roots.length = 0;
  assert.equal((await fetch(url)).status, 404);
});

test("preview denies mismatched hosts, unknown capabilities, traversal, dotfiles, non-assets and writes", async t => {
  const { cwd, parent, launch, roots } = await setup(t);
  const url = await launch();
  const other = path.join(parent, "second");
  roots.push(other);
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, "index.htm"), "second");
  const second = await launch("index.htm", other);
  assert.notEqual(url.origin, second.origin);
  assert.equal((await fetch(new URL(second.pathname, url))).status, 404);
  assert.equal((await fetch(url, { method: "POST" })).status, 404);
  await fs.writeFile(path.join(cwd, "private.json"), "{}");
  await fs.mkdir(path.join(cwd, ".secret"));
  await fs.writeFile(path.join(cwd, ".secret", "file.js"), "hidden");
  await fs.writeFile(path.join(parent, "outer.js"), "outside");
  const base = new URL("../", url).pathname;
  const status = (target: string, host = url.host) => new Promise<number | undefined>((resolve, reject) => {
    get({ hostname: url.hostname, port: url.port, path: target, headers: { Host: host } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on("error", reject);
  });
  assert.equal(await status(url.pathname, "example.invalid"), 404);
  assert.equal(await status("/style.css"), 404);
  for (const suffix of ["../outer.js", "%2e%2e/outer.js", "..%2fouter.js", "..%5couter.js", "%00.js",
    "private.json", ".secret/file.js", "%2esecret/file.js", "%zz", "/style.css", ""]) {
    assert.equal(await status(base + suffix), 404, suffix);
  }
});
