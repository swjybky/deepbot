import assert from "node:assert/strict";
import { readMobileAppSource } from "./app-source.mjs";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crc32, deflateSync, inflateRawSync } from "node:zlib";
import { CoordinatorServer } from "../../../packages/coordinator/src/server.ts";
import { DeepBotApp } from "../../../packages/agent/src/runtime/app.ts";
import { createDeterministicTestModels } from "../../../packages/agent/test/multihost-models.ts";
import { loginDevice } from "../../../packages/agent/src/multihost/device-session.ts";
import { grantPeer } from "../../../packages/agent/src/multihost/control-wire.ts";
import { PREVIEW_LIMIT, previewImageKey, previewLinkKey } from "../../../packages/agent/src/preview.ts";
import { shareFixtureAccounts, startSharePeer } from "./share-peer.mjs";
import { deviceIdentity, signChallenge } from "../ui/crypto.ts";
import { coordinatorPost, DeviceRelay } from "../ui/relay.ts";
import {
  createInlineImageSink,
  createMarkdownImageLoader,
  inlineImageSink,
  markdownBubbleImageMaxWidth,
  resolveMessageImagePreview,
} from "../ui/markdown-preview.ts";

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

const memoryBinarySink = () => {
  const parts = [];
  let finished = false;
  let released = false;
  return {
    get released() { return released; },
    factory: async (meta) => {
      const myParts = [];
      return {
        append: async (bytes) => { myParts.push(bytes); parts.push(bytes); },
        finish: async (sha) => {
          const all = Buffer.concat(myParts);
          assert.equal(all.length, meta.bytes);
          assert.equal(createHash("sha256").update(all).digest("hex"), sha);
          finished = true;
          return all.toString("base64");
        },
        release: async () => { if (!finished) released = true; },
      };
    },
  };
};

function extractZipEntries(buf) {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, "ZIP missing EOCD");
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const entries = new Map();
  for (let i = 0; i < entryCount; i++) {
    assert.equal(buf.readUInt32LE(cdOffset), 0x02014b50);
    const method = buf.readUInt16LE(cdOffset + 10);
    const crc = buf.readUInt32LE(cdOffset + 16);
    const compressedSize = buf.readUInt32LE(cdOffset + 20);
    const uncompressedSize = buf.readUInt32LE(cdOffset + 24);
    const nameLen = buf.readUInt16LE(cdOffset + 28);
    const extraLen = buf.readUInt16LE(cdOffset + 30);
    const commentLen = buf.readUInt16LE(cdOffset + 32);
    const localOffset = buf.readUInt32LE(cdOffset + 42);
    const name = buf.toString("utf8", cdOffset + 46, cdOffset + 46 + nameLen);
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50);
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    const content = method === 0 ? raw : method === 8 ? inflateRawSync(raw) : assert.fail(`Unsupported zip method ${method}`);
    assert.equal(content.length, uncompressedSize);
    assert.equal(crc32(content) >>> 0, crc);
    entries.set(name, Buffer.from(content));
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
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
    assert.match(traversalRes.state.message, /找不到文件/);

    const symlinkRes = await loadInline(inlineSource, await previewImageKey("shots/escaped.png"));
    assert.equal(symlinkRes.state.status, "ready");
    assert.ok(symlinkRes.state.file.content.startsWith("data:image/png;base64,"));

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

    // 4. Turning off files permission keeps chat-link Markdown images readable while blocking artifact parents.
    const diskArtifactRef = { ownerHostId: host, botId: bot.id, ownerEpoch: bot.ownerEpoch, source: { kind: "artifact", artifactId: "art-disk" } };
    const diskSrc = loader.sourceForParent(diskArtifactRef);
    await pc.mutate(l => { l.data.settings.permissions.files = false; });
    const allowedChatLinkRes = await loadInline(inlineSource, await previewImageKey("sample.png"));
    assert.equal(allowedChatLinkRes.state.status, "ready");
    const deniedArtifactRes = await loadInline(diskSrc, await previewImageKey("shots/sub.png"));
    assert.equal(deniedArtifactRes.state.status, "error");
    assert.match(deniedArtifactRes.state.message, /权限/);
    await pc.mutate(l => { l.data.settings.permissions.files = true; });

    // 5. Disk artifact and inline-text artifact parents also work.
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

test("sourceForMessage isolates scopeKey, produces messageImage refs, and shares concurrency and cancellation with sourceForParent", () => {
  const active = [];
  const cancelled = [];
  const loader = createMarkdownImageLoader((ref, update) => {
    active.push({ ref, update });
    return () => {
      const key = ref.source.kind === "messageImage" || ref.source.kind === "markdownImage" ? ref.source.imageKey : "";
      cancelled.push(`${ref.source.kind}:${key}`);
    };
  }, 2);

  const parentRef = { ownerHostId: "host-1", botId: "bot-1", ownerEpoch: 3, source: { kind: "artifact", artifactId: "art-1" } };
  const linkRef = { ownerHostId: "host-1", botId: "bot-1", ownerEpoch: 3, source: { kind: "messageLink", messageId: "msg-42", linkKey: "lk-1" } };
  const parentSrc = loader.sourceForParent(parentRef);
  const linkSrc = loader.sourceForParent(linkRef);
  const msgSrc = loader.sourceForMessage({ ownerHostId: "host-1", botId: "bot-1", ownerEpoch: 3, messageId: "msg-42" });

  assert.equal(msgSrc.scopeKey, "host-1:bot-1:3:message:msg-42");
  assert.notEqual(msgSrc.scopeKey, parentSrc?.scopeKey);
  assert.notEqual(msgSrc.scopeKey, linkSrc?.scopeKey);

  const seen = { parent: [], msg1: [], msg2: [] };
  const stopParent = parentSrc.load("p-1", s => seen.parent.push(s));
  const stopMsg1 = msgSrc.load("m-1", s => seen.msg1.push(s));
  const stopMsg2 = msgSrc.load("m-2", s => seen.msg2.push(s));
  assert.equal(active.length, 2);
  assert.deepEqual(active[1].ref, {
    ownerHostId: "host-1",
    botId: "bot-1",
    ownerEpoch: 3,
    source: { kind: "messageImage", messageId: "msg-42", imageKey: "m-1" },
  });

  // Cancel queued messageImage job before it starts, then finish parent job.
  stopMsg2();
  active[0].update({
    status: "ready",
    file: { meta: { name: "p.png", kind: "image", mime: "image/png", bytes: 4, originalBytes: 4, truncated: false, version: "1" }, content: "data:image/png;base64,AAAA" },
  });
  assert.equal(active.length, 2);
  assert.equal(seen.msg2.length, 0);

  // Cancel active messageImage job: cleanup runs and late updates are ignored.
  stopMsg1();
  assert.deepEqual(cancelled, ["messageImage:m-1"]);
  active[1].update({ status: "error", message: "late" });
  assert.equal(seen.msg1.length, 0);
  stopParent();
});

test("markdownBubbleImageMaxWidth and resolveMessageImagePreview handle paths, alt fallbacks, and non-file URLs", async () => {
  assert.equal(markdownBubbleImageMaxWidth(0), 274);
  assert.equal(markdownBubbleImageMaxWidth(-120), 274);
  assert.equal(markdownBubbleImageMaxWidth(200), 160);
  assert.equal(markdownBubbleImageMaxWidth(400), 308);
  assert.equal(markdownBubbleImageMaxWidth(600), 360);

  const relWithAlt = await resolveMessageImagePreview("msg-1", "shots/sub.png", "  对比图  ");
  assert.deepEqual(relWithAlt, {
    name: "对比图",
    source: { kind: "messageImage", messageId: "msg-1", imageKey: await previewImageKey("shots/sub.png") },
  });

  const relNoAlt = await resolveMessageImagePreview("msg-1", "shots/sub.png", "   ");
  assert.deepEqual(relNoAlt, {
    name: "sub.png",
    source: { kind: "messageImage", messageId: "msg-1", imageKey: await previewImageKey("shots/sub.png") },
  });

  const absRes = await resolveMessageImagePreview("msg-2", "/tmp/demo/report.png");
  assert.deepEqual(absRes, {
    name: "report.png",
    source: { kind: "messageImage", messageId: "msg-2", imageKey: await previewImageKey("/tmp/demo/report.png") },
  });

  const fileUrl = "file:///tmp/demo/preview%20shot.png";
  const fileUrlRes = await resolveMessageImagePreview("msg-3", fileUrl);
  assert.deepEqual(fileUrlRes, {
    name: "preview shot.png",
    source: { kind: "messageImage", messageId: "msg-3", imageKey: await previewImageKey(fileUrl) },
  });

  const winPath = "C:\\Users\\demo\\chart.png";
  const winRes = await resolveMessageImagePreview("msg-4", winPath);
  assert.deepEqual(winRes, {
    name: "chart.png",
    source: { kind: "messageImage", messageId: "msg-4", imageKey: await previewImageKey(winPath) },
  });

  const fallbackName = await resolveMessageImagePreview("msg-5", "/");
  assert.equal(fallbackName?.name, "图片");

  assert.equal(await resolveMessageImagePreview("msg-6", "https://example.com/a.png", "网页"), null);
  assert.equal(await resolveMessageImagePreview("msg-6", "http://example.com/a.png"), null);
  assert.equal(await resolveMessageImagePreview("msg-6", "javascript:alert(1)"), null);
  assert.equal(await resolveMessageImagePreview("msg-6", "data:image/png;base64,AAAA"), null);
  assert.equal(await resolveMessageImagePreview("msg-6", "ftp://example.com/a.png"), null);
  assert.equal(await resolveMessageImagePreview("msg-6", "   "), null);
});

test("Android DeviceRelay loads chat message Markdown images via sourceForMessage with hostedImages priority, workspace fallback, retry, and full preview", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-msg-md-img-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "msg-img@example.test", password = "isolated-account";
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

    const pcDataDir = join(dir, "pc");
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
    pc = await DeepBotApp.open({
      dataDir: pcDataDir,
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

    const hostedPng = makePng(48, 36, [220, 60, 80]);
    const hostedSha = createHash("sha256").update(hostedPng).digest("hex");
    mkdirSync(join(pcDataDir, "chat-images"), { recursive: true });
    writeFileSync(join(pcDataDir, "chat-images", hostedSha), hostedPng);

    // Create and immediately delete the original file outside workspace to prove hostedImages takes priority.
    const vanishedOriginal = join(outsideDir, "hosted-shot.png");
    writeFileSync(vanishedOriginal, hostedPng);
    unlinkSync(vanishedOriginal);

    const wsPng = makePng(64, 48, [30, 120, 230]);
    const absPng = makePng(72, 54, [170, 70, 210]);
    const retryPng = makePng(60, 60, [230, 150, 30]);
    writeFileSync(join(ws, "shots", "ws-pic.png"), wsPng);
    const absMsgPath = join(ws, "abs-msg.png");
    writeFileSync(absMsgPath, absPng);
    writeFileSync(join(ws, "not-an-image.txt"), "plain text", "utf8");
    const secretPath = join(outsideDir, "secret.png");
    writeFileSync(secretPath, wsPng);
    symlinkSync(secretPath, join(ws, "shots", "msg-escaped.png"));

    const hostedKey = await previewImageKey(vanishedOriginal);
    const msgId = "msg-inline-images";
    const msgText = [
      "下面是本次执行的结果截图：",
      `![托管快照](${vanishedOriginal})`,
      "![工作区相对](shots/ws-pic.png)",
      `![工作区绝对](<${absMsgPath}>)`,
      "![待恢复图片](shots/msg-retry.png)",
      "![越界目录](../../outside/secret.png)",
      "![符号链接](shots/msg-escaped.png)",
      "![非图片文本](not-an-image.txt)",
    ].join("\n\n");

    await pc.mutate(l => {
      l.data.messages.push({
        id: msgId,
        threadId: bot.threadId,
        author: { kind: "bot", id: bot.id },
        kind: "text",
        text: msgText,
        hostedImages: {
          [hostedKey]: {
            id: hostedSha,
            name: "hosted-shot.png",
            mimeType: "image/png",
            source: "turn",
          },
        },
        createdAt: Date.now(),
        requestId: "seed-msg-inline-images",
      });
    });

    const loader = createMarkdownImageLoader((ref, update) => link.viewFile(ref, inlineImageSink, update), 3);
    const msgSource = loader.sourceForMessage({
      ownerHostId: host,
      botId: bot.id,
      ownerEpoch: bot.ownerEpoch,
      messageId: msgId,
    });

    // 1. Hosted snapshot priority: loads cleanly even after original file is deleted and outside workspace.
    const hostedRes = await loadInline(msgSource, hostedKey);
    assert.equal(hostedRes.state.status, "ready");
    assert.equal(hostedRes.state.file.meta.kind, "image");
    assert.equal(hostedRes.state.file.meta.name, "hosted-shot.png");
    assert.ok(hostedRes.state.file.content.startsWith("data:image/png;base64,"));
    assert.deepEqual(Buffer.from(hostedRes.state.file.content.split(",")[1], "base64"), hostedPng);

    // 2. Workspace fallback when not hosted.
    const wsRes = await loadInline(msgSource, await previewImageKey("shots/ws-pic.png"));
    assert.equal(wsRes.state.status, "ready");
    assert.deepEqual(Buffer.from(wsRes.state.file.content.split(",")[1], "base64"), wsPng);

    const absRes = await loadInline(msgSource, await previewImageKey(absMsgPath));
    assert.equal(absRes.state.status, "ready");
    assert.deepEqual(Buffer.from(absRes.state.file.content.split(",")[1], "base64"), absPng);

    // 3. Missing image error + retry recovery after file creation.
    const retryKey = await previewImageKey("shots/msg-retry.png");
    const missingRes = await loadInline(msgSource, retryKey);
    assert.equal(missingRes.state.status, "error");
    assert.match(missingRes.state.message, /找不到文件/);

    writeFileSync(join(ws, "shots", "msg-retry.png"), retryPng);
    const recoveredRes = await loadInline(msgSource, retryKey);
    assert.equal(recoveredRes.state.status, "ready");
    assert.deepEqual(Buffer.from(recoveredRes.state.file.content.split(",")[1], "base64"), retryPng);

    // 4. Unreferenced key, missing relative path, readable symlink, and non-image handling.
    const unrefRes = await loadInline(msgSource, "0".repeat(64));
    assert.equal(unrefRes.state.status, "error");
    assert.match(unrefRes.state.message, /找不到该回复中的图片引用/);

    const traversalRes = await loadInline(msgSource, await previewImageKey("../../outside/secret.png"));
    assert.equal(traversalRes.state.status, "error");
    assert.match(traversalRes.state.message, /找不到文件/);

    const symlinkRes = await loadInline(msgSource, await previewImageKey("shots/msg-escaped.png"));
    assert.equal(symlinkRes.state.status, "ready");
    assert.ok(symlinkRes.state.file.content.startsWith("data:image/png;base64,"));

    const nonImageRes = await loadInline(msgSource, await previewImageKey("not-an-image.txt"));
    assert.equal(nonImageRes.state.status, "error");
    assert.match(nonImageRes.state.message, /支持的图片格式/);

    // 5. Click-to-zoom full preview: resolveMessageImagePreview -> link.viewFile.
    const resolvedHosted = await resolveMessageImagePreview(msgId, vanishedOriginal, "托管快照");
    assert.deepEqual(resolvedHosted, {
      name: "托管快照",
      source: { kind: "messageImage", messageId: msgId, imageKey: hostedKey },
    });
    const fullView = await new Promise((resolve, reject) => {
      const stop = link.viewFile(
        { ownerHostId: host, botId: bot.id, ownerEpoch: bot.ownerEpoch, source: resolvedHosted.source },
        inlineImageSink,
        (state) => {
          if (state.status === "ready") { stop(); resolve(state.file); }
          else if (state.status === "error") { stop(); reject(new Error(state.message)); }
        },
      );
    });
    assert.equal(fullView.meta.kind, "image");
    assert.deepEqual(Buffer.from(fullView.content.split(",")[1], "base64"), hostedPng);
  } finally {
    link?.stop();
    await pc?.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Android DeviceRelay negotiates fileTransferVersion, inspects files & directories securely, downloads files & zipped folders without disrupting mainPreview, and cleans up on cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-file-transfer-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "file-transfer@example.test", password = "isolated-account";
    server.auth.provisionAccount(email, password);
    const id = await deviceIdentity("Android 手机");
    const credentials = await loginDevice(id, { coordinatorUrl, email, password }, coordinatorPost(coordinatorUrl), challenge => signChallenge(id, challenge));

    let online = [], connected = false;
    link = new DeviceRelay({ identity: id, credentials }, {
      directory(list) { online = list; connected = true; },
      shares() {}, shareRevoked() {},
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

    // 1. Capability negotiation: directory.page, directory.unchanged, and snapshot.sync.res advertise fileTransferVersion === 1.
    const listing = await link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previewVersion: 1, syncVersion: 1, previews: true });
    assert.equal(listing.kind, "directory.page");
    assert.equal(listing.previewVersion, 1);
    assert.equal(listing.fileTransferVersion, 1);
    const bot = listing.bots.find(b => b.id === "xiaocai");
    assert.ok(bot);

    const unchanged = await link.request(host, {
      kind: "directory.sync.req",
      requestId: randomUUID(),
      directoryVersion: 2,
      panelVersion: 1,
      previewVersion: 1,
      syncVersion: 1,
      known: { signature: listing.signature },
      previews: true,
    });
    assert.equal(unchanged.kind, "directory.unchanged");
    assert.equal(unchanged.fileTransferVersion, 1);

    const snapSync = await link.request(host, { kind: "snapshot.sync.req", requestId: randomUUID(), previewVersion: 1 });
    assert.equal(snapSync.kind, "snapshot.sync.res");
    assert.equal(snapSync.fileTransferVersion, 1);

    const snap = await pc.ledgerSnapshot();
    const pcBot = snap.data.bots.find(b => b.id === bot.id);
    const ws = pcBot.workspace;
    const outsideDir = join(dir, "outside");
    mkdirSync(outsideDir, { recursive: true });

    const imgBytes = makePng(32, 24, [15, 160, 90]);
    const imgPath = join(ws, "photo.png");
    writeFileSync(imgPath, imgBytes);

    const mdPath = join(ws, "notes.md");
    const mdContent = "# 交付说明\n\n第一行正文";
    writeFileSync(mdPath, mdContent, "utf8");

    const jsonPath = join(ws, "config.json");
    writeFileSync(jsonPath, '{"ok":true,"count":3}\n', "utf8");

    const codePath = join(ws, "helper.ts");
    writeFileSync(codePath, "export const sum = (a: number, b: number) => a + b;\n", "utf8");

    const zipBytes = Buffer.from(Array.from({ length: 140 * 1024 }, (_, i) => (i * 31 + 7) & 0xff));
    // Prepend PKZIP magic bytes + binary tail so inspect treats it as a binary archive (> 64 KiB for multi-chunk download).
    zipBytes[0] = 0x50; zipBytes[1] = 0x4b; zipBytes[2] = 0x03; zipBytes[3] = 0x04;
    const zipPath = join(ws, "bundle.zip");
    writeFileSync(zipPath, zipBytes);

    const bundleDir = join(ws, "release-dir");
    mkdirSync(join(bundleDir, "nested", "empty-sub"), { recursive: true });
    const dirFileA = Buffer.from("alpha readme\n".repeat(400), "utf8");
    const dirFileB = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x42]);
    writeFileSync(join(bundleDir, "README.txt"), dirFileA);
    writeFileSync(join(bundleDir, "nested", "data.bin"), dirFileB);

    const emptyDir = join(ws, "empty-dir");
    mkdirSync(emptyDir, { recursive: true });

    const outsideSecret = join(outsideDir, "secret.zip");
    writeFileSync(outsideSecret, Buffer.from("top-secret"));
    const escapedLink = join(ws, "escaped.zip");
    symlinkSync(outsideSecret, escapedLink);
    const escapedInsideBundle = join(bundleDir, "leak.txt");
    symlinkSync(outsideSecret, escapedInsideBundle);

    const msgId = "msg-file-links";
    const missingPath = join(ws, "does-not-exist.zip");
    await pc.mutate(l => {
      l.data.messages.push({
        id: msgId,
        threadId: bot.threadId,
        author: { kind: "bot", id: bot.id },
        kind: "text",
        text: [
          `[图片](${pathToFileURL(imgPath).href})`,
          `[文档](${pathToFileURL(mdPath).href})`,
          `[配置](${pathToFileURL(jsonPath).href})`,
          `[代码](${pathToFileURL(codePath).href})`,
          `[压缩包](${pathToFileURL(zipPath).href})`,
          `[发布目录](${pathToFileURL(bundleDir).href}/)`,
          `[空目录](${pathToFileURL(emptyDir).href}/)`,
          `[越界文件](${pathToFileURL(outsideSecret).href})`,
          `[越界软链](${pathToFileURL(escapedLink).href})`,
          `[缺失文件](${pathToFileURL(missingPath).href})`,
        ].join(" "),
        createdAt: Date.now(),
        requestId: "seed-file-links",
      });
    });

    const refFor = async (href) => ({
      ownerHostId: host,
      botId: bot.id,
      ownerEpoch: bot.ownerEpoch,
      source: { kind: "messageLink", messageId: msgId, linkKey: await previewLinkKey(href) },
    });

    // 2. Inspect image, Markdown, JSON, code, archive, non-empty directory, and empty directory.
    const imgInfo = await link.inspectFile(await refFor(pathToFileURL(imgPath).href));
    assert.equal(imgInfo.entryType, "file");
    assert.equal(imgInfo.previewKind, "image");
    assert.equal(imgInfo.mime, "image/png");
    assert.equal(imgInfo.downloadable, true);

    const mdInfo = await link.inspectFile(await refFor(pathToFileURL(mdPath).href));
    assert.equal(mdInfo.entryType, "file");
    assert.equal(mdInfo.previewKind, "text");
    assert.equal(mdInfo.textFormat, "markdown");
    assert.equal(mdInfo.mime, "text/markdown");
    assert.equal(mdInfo.downloadable, true);

    const jsonInfo = await link.inspectFile(await refFor(pathToFileURL(jsonPath).href));
    assert.equal(jsonInfo.entryType, "file");
    assert.equal(jsonInfo.previewKind, "text");
    assert.equal(jsonInfo.textFormat, "json");
    assert.equal(jsonInfo.downloadable, true);

    const codeInfo = await link.inspectFile(await refFor(pathToFileURL(codePath).href));
    assert.equal(codeInfo.entryType, "file");
    assert.equal(codeInfo.previewKind, "text");
    assert.equal(codeInfo.textFormat, "code");
    assert.equal(codeInfo.downloadable, true);

    const zipInfo = await link.inspectFile(await refFor(pathToFileURL(zipPath).href));
    assert.equal(zipInfo.entryType, "file");
    assert.equal(zipInfo.previewKind, undefined);
    assert.equal(zipInfo.mime, "application/zip");
    assert.equal(zipInfo.bytes, zipBytes.length);
    assert.equal(zipInfo.downloadable, true);

    const dirHref = `${pathToFileURL(bundleDir).href}/`;
    const dirInfo = await link.inspectFile(await refFor(dirHref));
    assert.equal(dirInfo.entryType, "directory");
    assert.equal(dirInfo.previewKind, undefined);
    assert.equal(dirInfo.downloadName, "release-dir.zip");
    assert.equal(dirInfo.mime, "application/zip");
    assert.equal(dirInfo.fileCount, 2);
    assert.equal(dirInfo.bytes, dirFileA.length + dirFileB.length);
    assert.equal(dirInfo.downloadable, true);

    const emptyDirInfo = await link.inspectFile(await refFor(`${pathToFileURL(emptyDir).href}/`));
    assert.equal(emptyDirInfo.entryType, "directory");
    assert.equal(emptyDirInfo.downloadName, "empty-dir.zip");
    assert.equal(emptyDirInfo.fileCount, 0);
    assert.equal(emptyDirInfo.bytes, 0);
    assert.equal(emptyDirInfo.downloadable, true);

    // 3. Chat file links bypass workspace roots and permissions.files, while missing files still fail cleanly.
    const outsideInfo = await link.inspectFile(await refFor(pathToFileURL(outsideSecret).href));
    assert.equal(outsideInfo.downloadable, true);
    assert.equal(outsideInfo.downloadName, "secret.zip");
    const escapedInfo = await link.inspectFile(await refFor(pathToFileURL(escapedLink).href));
    assert.equal(escapedInfo.downloadable, true);
    await assert.rejects(link.inspectFile(await refFor(pathToFileURL(missingPath).href)), /找不到/);

    await pc.mutate(l => { l.data.settings.permissions.files = false; });
    const zipInfoPermsOff = await link.inspectFile(await refFor(pathToFileURL(zipPath).href));
    assert.equal(zipInfoPermsOff.downloadable, true);
    await pc.mutate(l => { l.data.settings.permissions.files = true; });

    // 4. Open a mainPreview and keep it active while downloading regular file & zipped directory.
    const mainStates = [];
    const mdRef = await refFor(pathToFileURL(mdPath).href);
    const mainReady = new Promise((resolve, reject) => {
      const stopMain = link.viewFile(mdRef, memoryTextSink, (s) => {
        mainStates.push(s);
        if (s.status === "ready") resolve({ file: s.file, stopMain });
        else if (s.status === "error") reject(new Error(s.message));
      });
    });
    const { file: mainFile, stopMain } = await mainReady;
    assert.equal(mainFile.content, mdContent);
    assert.equal(link.images.previews.size, 1);

    const zipSink = memoryBinarySink();
    const zipProgress = [];
    const zipDl = link.downloadFile(await refFor(pathToFileURL(zipPath).href), zipSink.factory, (rec, total) => {
      zipProgress.push([rec, total]);
    });
    const zipViewed = await zipDl.promise;
    assert.equal(zipViewed.meta.kind, "file");
    assert.equal(zipViewed.meta.name, "bundle.zip");
    assert.equal(zipViewed.meta.bytes, zipBytes.length);
    const downloadedZip = Buffer.from(zipViewed.content, "base64");
    assert.equal(createHash("sha256").update(downloadedZip).digest("hex"), createHash("sha256").update(zipBytes).digest("hex"));
    assert.ok(zipProgress.length >= 2);
    assert.deepEqual(zipProgress.at(-1), [zipBytes.length, zipBytes.length]);
    assert.equal(link.images.previews.size, 1, "completed download cleans up its preview receiver without removing mainPreview");

    const dirSink = memoryBinarySink();
    const dirDl = link.downloadFile(await refFor(dirHref), dirSink.factory, () => {});
    const dirViewed = await dirDl.promise;
    assert.equal(dirViewed.meta.kind, "archive");
    assert.equal(dirViewed.meta.name, "release-dir.zip");
    assert.equal(dirViewed.meta.mime, "application/zip");
    const archiveBuf = Buffer.from(dirViewed.content, "base64");
    const extracted = extractZipEntries(archiveBuf);
    assert.deepEqual([...extracted.keys()].sort(), ["README.txt", "nested/data.bin", "nested/empty-sub/"]);
    assert.equal(
      createHash("sha256").update(extracted.get("README.txt")).digest("hex"),
      createHash("sha256").update(dirFileA).digest("hex"),
    );
    assert.equal(
      createHash("sha256").update(extracted.get("nested/data.bin")).digest("hex"),
      createHash("sha256").update(dirFileB).digest("hex"),
    );
    assert.equal(extracted.has("leak.txt"), false, "symlink inside directory must not be archived");

    // Empty directory downloads as a valid empty PKZIP.
    const emptySink = memoryBinarySink();
    const emptyViewed = await link.downloadFile(await refFor(`${pathToFileURL(emptyDir).href}/`), emptySink.factory, () => {}).promise;
    assert.equal(emptyViewed.meta.kind, "archive");
    assert.equal(extractZipEntries(Buffer.from(emptyViewed.content, "base64")).size, 0);

    // 5. Cancelling an in-flight download releases sink, deletes preview entry, and leaves mainPreview untouched.
    let releasePause;
    let firstChunkEntered;
    const pausedChunk = new Promise(r => { firstChunkEntered = r; });
    let cancelSinkReleased = false;
    const slowSink = async () => ({
      append: async () => {
        firstChunkEntered();
        await new Promise(r => { releasePause = r; });
      },
      finish: async () => "",
      release: async () => { cancelSinkReleased = true; },
    });
    const cancelledDl = link.downloadFile(await refFor(pathToFileURL(zipPath).href), slowSink, () => {});
    await pausedChunk;
    cancelledDl.cancel();
    releasePause?.();
    await assert.rejects(cancelledDl.promise, /已取消下载/);
    await until(() => cancelSinkReleased, "sink.release called on download cancel");
    assert.equal(link.images.previews.size, 1);
    assert.equal(mainStates.some(s => s.status === "error"), false, "mainPreview remained unaffected across downloads and cancel");
    stopMain();
    assert.equal(link.images.previews.size, 0);
  } finally {
    link?.stop();
    await pc?.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Android DeviceRelay maps share: peer ownerHostId to owner hostId for inspectFile and downloadFile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-share-transfer-"));
  let fixture, desktop, phone;
  try {
    fixture = await startSharePeer(dir, { role: "owner", port: 0, native: true });
    const { coordinatorUrl } = fixture.localLogin;
    const guest = shareFixtureAccounts.guest, desktopEvents = [];
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guest-guard") };
    desktop = await DeepBotApp.open({
      dataDir: join(dir, "guest"),
      hostGuardEnv: env,
      multihost: { env },
      models: createDeterministicTestModels("guest desktop").models,
      provider: "test",
      modelId: "test-model",
      emit: event => desktopEvents.push(event),
    });
    await desktop.command({ type: "account.login", requestId: "desktop-login", coordinatorUrl, ...guest });

    const invite = await fixture.createInvite();
    await desktop.command({ type: "share.redeem", requestId: "desktop-import", link: invite.link });
    const imported = desktopEvents.find(e => e.type === "share.redeemed" && e.requestId === "desktop-import");
    assert.ok(imported?.grant);

    const ownerSnap = await fixture.peer.ledgerSnapshot();
    const ownerBot = ownerSnap.data.bots.find(b => b.id === fixture.bot.id);
    const ws = ownerBot.workspace;
    const sharedDir = join(ws, "shared-pack");
    mkdirSync(sharedDir, { recursive: true });
    const sharedDoc = Buffer.from("shared-pack-content\n", "utf8");
    writeFileSync(join(sharedDir, "readme.txt"), sharedDoc);
    const outsideDir = join(dir, "outside-shared");
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "mobile-table-overview.png");
    const outsidePng = makePng(2, 2, [20, 110, 220]);
    writeFileSync(outsideFile, outsidePng);
    const sharedHref = `${pathToFileURL(sharedDir).href}/`;
    const outsideHref = pathToFileURL(outsideFile).href;
    const sharedMsgId = "msg-shared-dir";
    await fixture.peer.mutate(l => {
      l.data.messages.push({
        id: sharedMsgId,
        threadId: ownerBot.threadId,
        author: { kind: "bot", id: ownerBot.id },
        kind: "text",
        text: `[共享目录](${sharedHref}) [目录外图片](${outsideHref})`,
        createdAt: Date.now(),
        requestId: "seed-shared-dir",
      });
    });

    const identity = await deviceIdentity("Android 手机");
    const credentials = await loginDevice(identity, { coordinatorUrl, ...guest }, coordinatorPost(coordinatorUrl), challenge => signChallenge(identity, challenge));
    let received = [];
    phone = new DeviceRelay({ identity, credentials }, {
      directory() {},
      shares(entries) { received = entries; },
      shareRevoked() {},
      packet() {},
      disconnected() {},
      revoked() {},
    });
    phone.start();
    const { grant, home } = await until(() => received.find(entry => entry.grant.grantId === imported.grant.grantId), "share entry");
    const peer = grantPeer(grant.grantId);
    const dirRes = await phone.request(peer, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previewVersion: 1 });
    assert.equal(dirRes.kind, "share.directory.res");
    assert.equal(dirRes.fileTransferVersion, 1);

    const ref = {
      ownerHostId: peer,
      botId: grant.botId,
      ownerEpoch: home.ownerEpoch,
      source: { kind: "messageLink", messageId: sharedMsgId, linkKey: await previewLinkKey(sharedHref) },
    };
    const info = await phone.inspectFile(ref);
    assert.equal(info.entryType, "directory");
    assert.equal(info.downloadName, "shared-pack.zip");
    assert.equal(info.fileCount, 1);

    const sink = memoryBinarySink();
    const viewed = await phone.downloadFile(ref, sink.factory, () => {}).promise;
    assert.equal(viewed.meta.kind, "archive");
    const extracted = extractZipEntries(Buffer.from(viewed.content, "base64"));
    assert.deepEqual([...extracted.keys()], ["readme.txt"]);
    assert.deepEqual(extracted.get("readme.txt"), sharedDoc);

    // Mobile guest can inspect, preview, and download outside-workspace file:// links on a shared Bot.
    const outsideRef = {
      ownerHostId: peer,
      botId: grant.botId,
      ownerEpoch: home.ownerEpoch,
      source: { kind: "messageLink", messageId: sharedMsgId, linkKey: await previewLinkKey(outsideHref) },
    };
    const outsideInfo = await phone.inspectFile(outsideRef);
    assert.equal(outsideInfo.entryType, "file");
    assert.equal(outsideInfo.previewKind, "image");
    assert.equal(outsideInfo.downloadName, "mobile-table-overview.png");
    assert.equal(outsideInfo.downloadable, true);
    const previewedOutside = await new Promise((resolve, reject) => {
      const stop = phone.viewFile(outsideRef, inlineImageSink, (state) => {
        if (state.status === "ready") { stop(); resolve(state.file); }
        else if (state.status === "error") { stop(); reject(new Error(state.message)); }
      });
    });
    assert.equal(previewedOutside.meta.kind, "image");
    const outsideDlSink = memoryBinarySink();
    const downloadedOutside = await phone.downloadFile(outsideRef, outsideDlSink.factory, () => {}).promise;
    assert.equal(downloadedOutside.meta.kind, "file");
    assert.deepEqual(Buffer.from(downloadedOutside.content, "base64"), outsidePng);
  } finally {
    phone?.stop();
    await desktop?.close();
    await fixture?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apps/mobile/App.tsx wires markdownImageSource to FileViewer and MobileMessageBubble", () => {
  const appSource = readMobileAppSource(mobileDir);
  assert.match(appSource, /<FileViewer\b[^\n]*\bmarkdownImageSource=\{m\.markdownImageSourceForParent\(/);
  assert.match(appSource, /markdownImageSourceForMessage\(/);
  assert.match(appSource, /renderImage=\{\(image:\s*TextViewImage\)\s*=>[\s\S]*?<MarkdownImage\b/);
  assert.match(appSource, /onImagePress=\{\(\{\s*image\s*\}\)\s*=>[\s\S]*?resolveMessageImagePreview\(/);
  assert.match(appSource, /prepareMobileMarkdown\(/);
  assert.match(appSource, /openMessageFileLink\(/);
  assert.match(appSource, /FileLinkDownloadModal/);
  assert.match(appSource, /mobile-preview-download/);
});
