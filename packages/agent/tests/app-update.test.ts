import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { UpdateState } from "../src/protocol.ts";
import { AppUpdater, newerVersion } from "../src/runtime/app-update.ts";
import { isAgentMessage } from "../src/wire.ts";

const linux = process.platform === "linux" ? {} : { skip: "installs a Linux package" };

/** A release server on this computer, an isolated HOME and an updater for an installed 1.3.21. */
async function fixture(options: { target?: string; contents?: { version: string; target: string }; installed?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "deepbot-update-test-"));
  const target = options.target ?? "linux-x64";
  const home = join(root, "home"), dataDir = join(root, "data"), buildInfo = join(root, "build-info.json");
  mkdirSync(home);
  if (options.installed !== false) writeFileSync(buildInfo, JSON.stringify({ version: "1.3.21", target }));

  const folder = join(root, "package", `DeepBot-1.4.0-${target}`);
  mkdirSync(join(folder, "app/deepbot-runtime"), { recursive: true });
  writeFileSync(join(folder, "app/deepbot-runtime/build-info.json"), JSON.stringify(options.contents ?? { version: "1.4.0", target }));
  writeFileSync(join(folder, "install.sh"), 'printf "%s" "${DEEPBOT_RELEASE_API-unset}" > "$HOME/installed"\n');
  const archive = join(root, "package.tar.xz");
  execFileSync("tar", ["-cJf", archive, "-C", join(root, "package"), `DeepBot-1.4.0-${target}`]);
  const bytes = readFileSync(archive);

  const release: Record<string, unknown> = {};
  let status = 200, requests = 0, body: Buffer = bytes;
  const server = createServer((request, response) => {
    requests++;
    if (request.url === "/latest") response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(release));
    else response.writeHead(200).end(body);
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const publish = (version: string, asset: Record<string, unknown> = {}) => Object.assign(release, {
    tag_name: `v${version}`, html_url: `https://github.com/swjybky/deepbot/releases/tag/v${version}`,
    assets: [
      { name: "SHA256SUMS", state: "uploaded", size: 10, digest: `sha256:${"0".repeat(64)}`, browser_download_url: `${origin}/sums` },
      { name: `DeepBot-${version}-${target}.tar.xz`, state: "uploaded", size: bytes.length,
        digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, browser_download_url: `${origin}/package`, ...asset },
    ],
  });
  publish("1.4.0");

  const before = { HOME: process.env.HOME, api: process.env.DEEPBOT_RELEASE_API };
  process.env.HOME = home;
  process.env.DEEPBOT_RELEASE_API = `${origin}/latest`;
  const states: UpdateState[] = [];
  const updater = new AppUpdater({ dataDir, buildInfo, emit: state => {
    assert(isAgentMessage({ type: "update.state", update: state, seq: 0 }), JSON.stringify(state));
    states.push(structuredClone(state));
  } });
  return {
    updater, states, publish, dataDir,
    last: () => states.at(-1)!,
    phases: () => states.map(s => s.phase).filter((phase, i, all) => phase !== all[i - 1]),
    marker: join(home, "installed"),
    requests: () => requests,
    respond: (next: { status?: number; body?: Buffer }) => { status = next.status ?? status; body = next.body ?? body; },
    async cleanup() {
      updater.close();
      process.env.HOME = before.HOME;
      if (before.api === undefined) delete process.env.DEEPBOT_RELEASE_API; else process.env.DEEPBOT_RELEASE_API = before.api;
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("update versions compare by number", () => {
  assert(newerVersion("1.3.21", "1.3.9"));
  assert(newerVersion("1.10.0", "1.9.9"));
  assert(newerVersion("2.0.0", "1.99.99"));
  assert(!newerVersion("1.3.21", "1.3.21"));
  assert(!newerVersion("1.0.0", "1.3.21"));
});

test("a checkout without a package neither checks nor installs", async () => {
  const f = await fixture({ installed: false });
  try {
    f.updater.report();
    for (const command of ["update.check", "update.install", "update.restart"] as const) await f.updater.command(command);
    assert.deepEqual(f.phases(), ["idle"]);
    assert.equal(f.last().currentVersion, undefined);
    assert.equal(f.requests(), 0);
  } finally { await f.cleanup(); }
});

test("an update downloads, verifies and installs the package", linux, async () => {
  const f = await fixture();
  try {
    await f.updater.command("update.check");
    assert.equal(f.last().phase, "available");
    assert.equal(f.last().latestVersion, "1.4.0");
    assert.equal(f.last().method, "install");
    assert.equal(existsSync(f.marker), false);

    // A folder left by an interrupted update goes away. Other cache content stays.
    mkdirSync(join(f.dataDir, "cache/update-old"), { recursive: true });
    mkdirSync(join(f.dataDir, "cache/images"));
    await f.updater.command("update.install");
    assert.deepEqual(f.phases(), ["checking", "available", "downloading", "installing", "installed"]);
    assert.equal(readFileSync(f.marker, "utf8"), "unset");
    assert.deepEqual(readdirSync(join(f.dataDir, "cache")), ["images"]);

    // A second check keeps offering the restart.
    await f.updater.command("update.check");
    assert.equal(f.last().phase, "installed");
  } finally { await f.cleanup(); }
});

test("a damaged or mismatched package is never installed", linux, async () => {
  const f = await fixture();
  try {
    await f.updater.command("update.check");
    const good = f.last().bytes!;
    f.respond({ body: Buffer.alloc(good, 1) });
    await f.updater.command("update.install");
    assert.match(f.last().message!, /校验不通过/);
    f.respond({ body: Buffer.alloc(good + 1, 1) });
    await f.updater.command("update.install");
    assert.match(f.last().message!, /比发布的大/);
    assert.equal(existsSync(f.marker), false);
    assert.deepEqual(readdirSync(join(f.dataDir, "cache")), []);
  } finally { await f.cleanup(); }
  const other = await fixture({ contents: { version: "1.3.0", target: "linux-x64" } });
  try {
    await other.updater.command("update.check");
    await other.updater.command("update.install");
    assert.match(other.last().message!, /不一致/);
    assert.equal(existsSync(other.marker), false);
  } finally { await other.cleanup(); }
});

test("update checks explain every other outcome", async () => {
  const f = await fixture();
  try {
    f.publish("1.3.21");
    await f.updater.command("update.check");
    assert.equal(f.last().phase, "latest");
    f.publish("1.0.0");
    await f.updater.command("update.check");
    assert.equal(f.last().phase, "latest");
    f.publish("1.4.0", { name: "DeepBot-1.4.0-solaris-sparc.zip" });
    await f.updater.command("update.check");
    assert.match(f.last().message!, /没有适合这台电脑/);
    f.publish("1.4.0", { browser_download_url: "https://example.com/package" });
    await f.updater.command("update.check");
    assert.match(f.last().message!, /信息不完整/);
    f.publish("1.4.0", { digest: null });
    await f.updater.command("update.check");
    assert.match(f.last().message!, /信息不完整/);
    await f.updater.command("update.install");
    assert.match(f.last().message!, /请先检查更新/);
    await f.updater.command("update.restart");
    assert.match(f.last().message!, /还没有装好/);
    for (const [status, message] of [[404, /还没有发布/], [403, /限制了访问/], [500, /500/]] as const) {
      f.respond({ status });
      await f.updater.command("update.check");
      assert.match(f.last().message!, message);
    }
    process.env.DEEPBOT_RELEASE_API = "https://example.com/latest";
    await f.updater.command("update.check");
    assert.match(f.last().message!, /只能指向本机/);
  } finally { await f.cleanup(); }
});

test("macOS and Windows get a link and no automatic install", async () => {
  const f = await fixture({ target: "macos-arm64" });
  try {
    await f.updater.command("update.check");
    assert.equal(f.last().method, "download");
    assert.match(f.last().downloadUrl!, /\/package$/);
    await f.updater.command("update.install");
    assert.equal(f.last().phase, "error");
    assert.equal(existsSync(f.marker), false);
  } finally { await f.cleanup(); }
});
