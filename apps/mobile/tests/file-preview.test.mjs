import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { CoordinatorServer } from "../../../packages/coordinator/src/server.ts";
import { DeepBotApp } from "../../../packages/agent/src/runtime/app.ts";
import { createDeterministicTestModels } from "../../../packages/agent/test/multihost-models.ts";
import { loginDevice } from "../../../packages/agent/src/multihost/device-session.ts";
import { PREVIEW_LIMIT, previewImageKey, previewLinkKey } from "../../../packages/agent/src/preview.ts";
import { deviceIdentity, signChallenge } from "../ui/crypto.ts";
import { coordinatorPost, DeviceRelay } from "../ui/relay.ts";
import { createInlineImageSink, createMarkdownImageLoader, inlineImageSink } from "../ui/markdown-preview.ts";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])) >>> 0, 0);
  return Buffer.concat([head, tag, data, crc]);
}

function makePng(width = 64, height = 48, rgb = [40, 140, 220]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * stride + 1 + x * 4;
      raw[off] = rgb[0];
      raw[off + 1] = rgb[1];
      raw[off + 2] = rgb[2];
      raw[off + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const memoryTextSink = async () => {
  const parts = [];
  return {
    append: async (bytes) => { parts.push(bytes); },
    finish: async () => Buffer.concat(parts).toString("utf8"),
    release: async () => {},
  };
};

async function until(fn, label = "condition") {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

function loadInline(source, imageKey) {
  return new Promise((resolve) => {
    const states = [];
    const stop = source.load(imageKey, (state) => {
      states.push(state);
      if (state.status !== "loading") resolve({ state, states, stop });
    });
  });
}

test("createInlineImageSink validates image metadata, checks SHA-256, enforces budget, and releases on cancel/finish", async () => {
  const sinkFactory = createInlineImageSink(100);
  await assert.rejects(
    sinkFactory({ name: "a.txt", kind: "text", mime: "text/plain", bytes: 10, originalBytes: 10, truncated: false, version: "1" }),
    /支持的图片格式/,
  );
  await assert.rejects(
    sinkFactory({ name: "huge.png", kind: "image", mime: "image/png", bytes: PREVIEW_LIMIT.image + 1, originalBytes: PREVIEW_LIMIT.image + 1, truncated: false, version: "1" }),
    /无效|过大/,
  );

  const validMeta = { name: "a.png", kind: "image", mime: "image/png", bytes: 60, originalBytes: 60, truncated: false, version: "1" };
  const s1 = await sinkFactory(validMeta);
  await assert.rejects(sinkFactory(validMeta), /过大/);
  await s1.release();

  const bytes = Uint8Array.from({ length: 60 }, (_, i) => i + 1);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const s2 = await sinkFactory(validMeta);
  await s2.append(bytes);
  await assert.rejects(s2.finish("0".repeat(64)), /校验失败/);

  // Reservation was freed in finish() finally block, so a full-budget image can run again.
  const s3 = await sinkFactory({ ...validMeta, bytes: 100, originalBytes: 100 });
  const bytes100 = Uint8Array.from({ length: 100 }, (_, i) => i);
  const sha100 = createHash("sha256").update(bytes100).digest("hex");
  await s3.append(bytes100);
  const uri = await s3.finish(sha100);
  assert.ok(uri.startsWith("data:image/png;base64,"));
  assert.equal(createHash("sha256").update(Buffer.from(uri.split(",")[1], "base64")).digest("hex"), sha100);
});

test("createMarkdownImageLoader bounds concurrency and cleanly cancels queued or active jobs", async () => {
  const active = [];
  const cancelled = [];
  const loader = createMarkdownImageLoader((ref, update) => {
    active.push({ ref, update });
    return () => { cancelled.push(ref.source.kind === "markdownImage" ? ref.source.imageKey : ""); };
  }, 2);
  const parentRef = { ownerHostId: "host-1", botId: "bot-1", ownerEpoch: 0, source: { kind: "artifact", artifactId: "art-1" } };
  assert.equal(loader.sourceForParent({ ...parentRef, source: { kind: "chatImage", messageId: "m1", imageId: "img1" } }), undefined);
  const src = loader.sourceForParent(parentRef);
  assert.ok(src);

  const seen = { a: [], b: [], c: [] };
  const stopA = src.load("k-a", s => seen.a.push(s));
  const stopB = src.load("k-b", s => seen.b.push(s));
  const stopC = src.load("k-c", s => seen.c.push(s));
  assert.equal(active.length, 2);

  // Cancel queued C before it ever starts, then finish A so nothing starts for C.
  stopC();
  active[0].update({ status: "ready", file: { meta: { name: "a.png", kind: "image", mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "1" }, content: "data:image/png;base64,AAAA" } });
  assert.equal(active.length, 2);
  assert.equal(seen.c.length, 0);

  // Cancel active B and ensure its cleanup ran without forwarding stale updates.
  stopB();
  assert.deepEqual(cancelled, ["k-b"]);
  active[1].update({ status: "error", message: "late" });
  assert.equal(seen.b.length, 0);
  stopA();
});

test("Android DeviceRelay loads Markdown inline images over preview channel with permission checks, retry, and multi-stream isolation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-md-preview-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "md-preview@example.test", password = "isolated-account";
    server.auth.provisionAccount(email, password);
    const id = await deviceIdentity("Android 手机");
    const credentials = await loginDevice(id, { coordinatorUrl, email, password }, coordinatorPost(coordinatorUrl), challenge => signChallenge(id, challenge));

    let online = [], connected = false;
    link = new DeviceRelay({ identity: id, credentials }, {
      directory(list) { online = list; connected = true; },
      disconnected() { connected = false; },
      packet() {},
      revoked() {},
    });
    link.start();
    await until(() => connected);

    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
    pc = await DeepBotApp.open({
      dataDir: join(dir, "pc"),
      provider: "test",
      modelId: "test-model",
      hostGuardEnv: env,
      multihost: { env },
      models: createDeterministicTestModels("PC").models,
      emit() {},
    });
    await pc.command({ type: "account.login", requestId: "pc-login", coordinatorUrl, email, password, deviceLabel: "PC" });
    const host = (await until(() => online.find(h => h.online))).hostId;
    const listing = await link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previewVersion: 1, previews: true });
    assert.equal(listing.previewVersion, 1);
    const bot = listing.bots.find(b => b.id === "xiaocai");
    assert.ok(bot);

    const snap = await pc.ledgerSnapshot();
    const pcBot = snap.data.bots.find(b => b.id === bot.id);
    const ws = pcBot.workspace;
    mkdirSync(join(ws, "shots"), { recursive: true });
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });

    const samplePng = makePng(64, 48, [30, 120, 230]);
    const subPng = makePng(80, 60, [20, 180, 110]);
    const absPng = makePng(72, 54, [170, 70, 210]);
    const retryPng = makePng(60, 60, [230, 150, 30]);
    writeFileSync(join(ws, "sample.png"), samplePng);
    writeFileSync(join(ws, "shots", "sub.png"), subPng);
    const absPath = join(ws, "abs-pic.png");
    writeFileSync(absPath, absPng);
    writeFileSync(join(ws, "not-an-image.txt"), "plain text content", "utf8");
    const secretPath = join(outsideDir, "secret.png");
    writeFileSync(secretPath, samplePng);
    symlinkSync(secretPath, join(ws, "shots", "escaped.png"));

    const mixedMdPath = join(ws, "mixed.md");
    const inlineMdPath = join(ws, "inline-img.md");
    const mixedMd = [
      "# 混合预览测试",
      "![相对同目录](sample.png)",
      "![相对子目录](shots/sub.png)",
      `![绝对路径](<${absPath}>)`,
      `![FileURL](${pathToFileURL(absPath).href})`,
      "![待恢复图片](shots/retry-later.png)",
      "![越界目录](../../outside/secret.png)",
      "![符号链接](shots/escaped.png)",
      "![非图片文本](not-an-image.txt)",
      "![网页图片](https://example.com/chart.png)",
      "其余正文在部分图片失败时依然完整可读。",
    ].join("\n\n");
    writeFileSync(mixedMdPath, mixedMd, "utf8");
    writeFileSync(inlineMdPath, "# 架构说明\n\n![架构图](sample.png)\n\n正文段落验证。", "utf8");

    const msgId = "msg-md-links";
    await pc.mutate(l => {
      l.data.works.push({
        id: "w-md", ownerBotId: bot.id, threadId: bot.threadId, title: "预览测试", goal: "验证",
        criteria: [], scope: "", state: "open", phase: "done", outcome: "done", revision: 1,
        progress: "", cwd: ws, createdAt: Date.now(), updatedAt: Date.now(), artifactIds: ["art-disk", "art-inline"], sourceMessageIds: [],
      });
      l.data.artifacts.push(
        { id: "art-disk", workId: "w-md", name: "mixed.md", path: mixedMdPath, createdAt: Date.now() },
        { id: "art-inline", workId: "w-md", name: "inline-note.md", text: "# 内联产物\n\n![内联相对](sample.png)", createdAt: Date.now() },
      );
      l.data.messages.push({
        id: msgId,
        threadId: bot.threadId,
        author: { kind: "bot", id: bot.id },
        kind: "text",
        text: `[mixed.md](${mixedMdPath}) 与 [inline-img.md](${inlineMdPath})`,
        createdAt: Date.now(),
        requestId: "seed-md-links",
      });
    });

    const loader = createMarkdownImageLoader((ref, update) => link.viewFile(ref, inlineImageSink, update), 3);

    // 1. Open parent Markdown via messageLink and keep it mounted while loading multiple inline images concurrently.
    const parentRef = {
      ownerHostId: host,
      botId: bot.id,
      ownerEpoch: bot.ownerEpoch,
      source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(mixedMdPath) },
    };
    const parentStates = [];
    const parentReady = new Promise((resolve, reject) => {
      const stopParent = link.viewFile(parentRef, memoryTextSink, (state) => {
        parentStates.push(state);
        if (state.status === "ready") resolve({ file: state.file, stopParent });
        else if (state.status === "error") reject(new Error(state.message));
      });
    });
    const { file: parentFile, stopParent } = await parentReady;
    assert.equal(parentFile.meta.mime, "text/markdown");
    assert.equal(parentFile.content, mixedMd);

    const inlineSource = loader.sourceForParent(parentRef);
    assert.ok(inlineSource);

    const validTargets = ["sample.png", "shots/sub.png", absPath, pathToFileURL(absPath).href];
    const validResults = await Promise.all(validTargets.map(async (target) => loadInline(inlineSource, await previewImageKey(target))));
    for (const res of validResults) {
      assert.equal(res.state.status, "ready");
      assert.equal(res.state.file.meta.kind, "image");
      assert.ok(res.state.file.content.startsWith("data:image/png;base64,"));
      const decoded = Buffer.from(res.state.file.content.split(",")[1], "base64");
      assert.deepEqual(decoded.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    }
    // Parent preview stayed ready and was NOT closed or invalidated!
    assert.equal(parentStates.some(s => s.status === "error"), false);

    // 2. Failure isolation and permission boundaries.
    const missingKey = await previewImageKey("shots/retry-later.png");
    const missingRes = await loadInline(inlineSource, missingKey);
    assert.equal(missingRes.state.status, "error");
    assert.match(missingRes.state.message, /找不到文件/);

    const traversalRes = await loadInline(inlineSource, await previewImageKey("../../outside/secret.png"));
    assert.equal(traversalRes.state.status, "error");
    assert.match(traversalRes.state.message, /路径不在/);

    const symlinkRes = await loadInline(inlineSource, await previewImageKey("shots/escaped.png"));
    assert.equal(symlinkRes.state.status, "error");
    assert.match(symlinkRes.state.message, /路径不在/);

    const nonImageRes = await loadInline(inlineSource, await previewImageKey("not-an-image.txt"));
    assert.equal(nonImageRes.state.status, "error");
    assert.match(nonImageRes.state.message, /支持的图片格式/);

    const unrefRes = await loadInline(inlineSource, "0".repeat(64));
    assert.equal(unrefRes.state.status, "error");
    assert.match(unrefRes.state.message, /找不到该文档中的图片引用/);

    // 3. Real retry recovery once the missing image is created on the owner PC.
    writeFileSync(join(ws, "shots", "retry-later.png"), retryPng);
    const recoveredRes = await loadInline(inlineSource, missingKey);
    assert.equal(recoveredRes.state.status, "ready");
    assert.ok(recoveredRes.state.file.content.startsWith("data:image/png;base64,"));

    // 4. Turning off files permission blocks inline Markdown image loads on the owner.
    await pc.mutate(l => { l.data.settings.permissions.files = false; });
    const deniedRes = await loadInline(inlineSource, await previewImageKey("sample.png"));
    assert.equal(deniedRes.state.status, "error");
    assert.match(deniedRes.state.message, /权限/);
    await pc.mutate(l => { l.data.settings.permissions.files = true; });

    // 5. Disk artifact and inline-text artifact parents also work.
    const diskArtifactRef = { ownerHostId: host, botId: bot.id, ownerEpoch: bot.ownerEpoch, source: { kind: "artifact", artifactId: "art-disk" } };
    const diskSrc = loader.sourceForParent(diskArtifactRef);
    const diskImgRes = await loadInline(diskSrc, await previewImageKey("shots/sub.png"));
    assert.equal(diskImgRes.state.status, "ready");

    const inlineArtifactRef = { ownerHostId: host, botId: bot.id, ownerEpoch: bot.ownerEpoch, source: { kind: "artifact", artifactId: "art-inline" } };
    const inlineArtSrc = loader.sourceForParent(inlineArtifactRef);
    const inlineArtImgRes = await loadInline(inlineArtSrc, await previewImageKey("sample.png"));
    assert.equal(inlineArtImgRes.state.status, "ready");

    // 6. Opening a second main FileViewer closes only the previous main preview without breaking inline images.
    const secondParentRef = {
      ownerHostId: host,
      botId: bot.id,
      ownerEpoch: bot.ownerEpoch,
      source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(inlineMdPath) },
    };
    const secondReady = await new Promise((resolve, reject) => {
      const stop = link.viewFile(secondParentRef, memoryTextSink, (state) => {
        if (state.status === "ready") resolve({ file: state.file, stop });
        else if (state.status === "error") reject(new Error(state.message));
      });
    });
    assert.match(secondReady.file.content, /架构说明/);
    const secondInline = loader.sourceForParent(secondParentRef);
    const secondImgRes = await loadInline(secondInline, await previewImageKey("sample.png"));
    assert.equal(secondImgRes.state.status, "ready");
    stopParent();
    secondReady.stop();

    // 7. Disconnecting the relay cleanly clears any in-flight preview receivers.
    const beforeDisconnect = new Promise((resolve) => {
      secondInline.load(missingKey, (state) => {
        if (state.status === "error") resolve(state);
      });
    });
    link.stop();
    const disconnectedState = await beforeDisconnect;
    assert.equal(disconnectedState.status, "error");
    assert.equal(link.images.previews.size, 0);
  } finally {
    link?.stop();
    await pc?.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apps/mobile/App.tsx wires markdownImageSource to FileViewer", () => {
  const appSource = readFileSync(join(mobileDir, "App.tsx"), "utf8");
  assert.match(appSource, /<FileViewer\b[^\n]*\bmarkdownImageSource=\{m\.markdownImageSourceForParent\(/);
});
