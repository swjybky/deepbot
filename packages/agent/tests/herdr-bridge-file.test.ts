import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startHerdrBridge } from "@deepbot/herdr-bridge";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAwUBAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

test("herdr-bridge /api/herdr/file streams local images for GET and returns metadata for HEAD across tmp and /var/tmp", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-file-data-"));
  const tmpImgDir = mkdtempSync(join(tmpdir(), "deepbot-herdr-file-tmp-"));
  const varTmpDir = mkdtempSync(join("/var/tmp", "deepbot-herdr-file-vartmp-"));
  const bridge = await startHerdrBridge({ dataDir });
  try {
    const auth = { authorization: `Bearer ${bridge.token}` };
    const pngInTmp = join(tmpImgDir, "sample.png");
    const pngInVarTmp = join(varTmpDir, "evidence.png");
    const txtInTmp = join(tmpImgDir, "secret.txt");
    const escapedLink = join(tmpImgDir, "escape.png");
    writeFileSync(pngInTmp, TINY_PNG);
    writeFileSync(pngInVarTmp, TINY_PNG);
    writeFileSync(txtInTmp, "not-an-image");
    symlinkSync("/etc/hosts", escapedLink);

    // HEAD returns headers with zero body
    const headRes = await fetch(`${bridge.url}/api/herdr/file?path=${encodeURIComponent(pngInTmp)}`, {
      method: "HEAD",
      headers: auth,
    });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-type"), "image/png");
    assert.equal(Number(headRes.headers.get("content-length")), TINY_PNG.byteLength);
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    // GET streams exact image bytes (works via query token for <Image src=...>)
    const getRes = await fetch(
      `${bridge.url}/api/herdr/file?path=${encodeURIComponent(pngInTmp)}&token=${encodeURIComponent(bridge.token)}`,
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await getRes.arrayBuffer()), TINY_PNG);

    // /var/tmp image (used by isolated verify screenshots) is allowed
    const varTmpRes = await fetch(`${bridge.url}/api/herdr/file?path=${encodeURIComponent(pngInVarTmp)}`, {
      headers: auth,
    });
    assert.equal(varTmpRes.status, 200);
    assert.deepEqual(Buffer.from(await varTmpRes.arrayBuffer()), TINY_PNG);

    // Missing image returns 404
    const missingRes = await fetch(
      `${bridge.url}/api/herdr/file?path=${encodeURIComponent(join(tmpImgDir, "missing.png"))}`,
      { headers: auth },
    );
    assert.equal(missingRes.status, 404);

    // Relative path rejected with 400
    const relRes = await fetch(`${bridge.url}/api/herdr/file?path=${encodeURIComponent("./sample.png")}`, {
      headers: auth,
    });
    assert.equal(relRes.status, 400);

    // Non-image extension rejected with 403
    const txtRes = await fetch(`${bridge.url}/api/herdr/file?path=${encodeURIComponent(txtInTmp)}`, {
      headers: auth,
    });
    assert.equal(txtRes.status, 403);

    // Symlink escaping allowed directories rejected with 403
    const escapeRes = await fetch(`${bridge.url}/api/herdr/file?path=${encodeURIComponent(escapedLink)}`, {
      headers: auth,
    });
    assert.equal(escapeRes.status, 403);
  } finally {
    await bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(tmpImgDir, { recursive: true, force: true });
    rmSync(varTmpDir, { recursive: true, force: true });
  }
});
