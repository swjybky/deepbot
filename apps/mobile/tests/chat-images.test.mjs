import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { readMobileAppSource } from "./app-source.mjs";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { CoordinatorServer } from "../../../packages/coordinator/src/server.ts";
import { DeepBotApp } from "../../../packages/agent/src/runtime/app.ts";
import { createDeterministicTestModels } from "../../../packages/agent/test/multihost-models.ts";
import { loginDevice } from "../../../packages/agent/src/multihost/device-session.ts";
import { deviceIdentity, signChallenge } from "../ui/crypto.ts";
import { coordinatorPost, DeviceRelay } from "../ui/relay.ts";
import {
  createChatImageStore,
  decodeBase64Prefix,
  fitChatImageBox,
  INLINE_IMAGE_MAX_HEIGHT,
  inlineImageMaxWidth,
  parseImageDimensionsFromBase64,
} from "../ui/chat-images.ts";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])) >>> 0, 0);
  return Buffer.concat([head, tag, data, crc]);
}

function makePng(width = 320, height = 240, rgb = [36, 128, 224]) {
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

function makeJpegHeader(width, height) {
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  const exifPayload = Buffer.alloc(18, 0x11);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, 0x00, 2 + exifPayload.length]), exifPayload]);
  const sof0 = Buffer.alloc(13);
  sof0[0] = 0xff;
  sof0[1] = 0xc0;
  sof0.writeUInt16BE(11, 2);
  sof0[4] = 8;
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 1;
  sof0[10] = 1;
  sof0[11] = 0x11;
  sof0[12] = 0;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, app1, sof0, Buffer.from([0xff, 0xda, 0x00, 0x02, 0xff, 0xd9])]);
}

function makeWebpVp8(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[23] = 0x9d;
  buf[24] = 0x01;
  buf[25] = 0x2a;
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

function makeWebpVp8L(width, height) {
  const buf = Buffer.alloc(25);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(17, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(5, 16);
  buf[20] = 0x2f;
  buf.writeUInt32LE((((height - 1) & 0x3fff) << 14) | ((width - 1) & 0x3fff), 21);
  return buf;
}

function makeWebpVp8X(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf.writeUIntLE(width - 1, 24, 3);
  buf.writeUIntLE(height - 1, 27, 3);
  return buf;
}

async function until(fn, label = "condition") {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

test("parseImageDimensionsFromBase64 decodes PNG, JPEG, and WebP headers and ignores corrupt payloads", () => {
  const pngUri = `data:image/png;base64,${makePng(480, 320).toString("base64")}`;
  assert.deepEqual(parseImageDimensionsFromBase64(pngUri), { width: 480, height: 320 });

  const jpgUri = `data:image/jpeg;base64,${makeJpegHeader(640, 960).toString("base64")}`;
  assert.deepEqual(parseImageDimensionsFromBase64(jpgUri), { width: 640, height: 960 });

  assert.deepEqual(parseImageDimensionsFromBase64(`data:image/webp;base64,${makeWebpVp8(800, 600).toString("base64")}`), { width: 800, height: 600 });
  assert.deepEqual(parseImageDimensionsFromBase64(`data:image/webp;base64,${makeWebpVp8L(333, 222).toString("base64")}`), { width: 333, height: 222 });
  assert.deepEqual(parseImageDimensionsFromBase64(`data:image/webp;base64,${makeWebpVp8X(1920, 1080).toString("base64")}`), { width: 1920, height: 1080 });

  assert.equal(parseImageDimensionsFromBase64("data:text/plain;base64,SGVsbG8="), null);
  assert.equal(parseImageDimensionsFromBase64("data:image/png;base64,not-valid-b64!"), null);
  assert.equal(parseImageDimensionsFromBase64("https://example.com/a.png"), null);
  assert.equal(decodeBase64Prefix("!!!", 16).length, 0);
});

test("fitChatImageBox and inlineImageMaxWidth preserve aspect ratio across portrait, landscape, tiny, and wide bounds", () => {
  assert.equal(inlineImageMaxWidth(0, true), 252);
  assert.equal(inlineImageMaxWidth(360, true), 252);
  assert.equal(inlineImageMaxWidth(360, false), 264);
  assert.equal(inlineImageMaxWidth(240, false), 188);

  const landscape = fitChatImageBox({ width: 1200, height: 600 }, { maxWidth: 252, maxHeight: INLINE_IMAGE_MAX_HEIGHT });
  assert.deepEqual(landscape, { width: 252, height: 126 });

  const portrait = fitChatImageBox({ width: 400, height: 800 }, { maxWidth: 264, maxHeight: INLINE_IMAGE_MAX_HEIGHT });
  assert.deepEqual(portrait, { width: 140, height: 280 });

  const square = fitChatImageBox({ width: 200, height: 200 }, { maxWidth: 252, maxHeight: INLINE_IMAGE_MAX_HEIGHT });
  assert.deepEqual(square, { width: 200, height: 200 });

  const tiny = fitChatImageBox({ width: 40, height: 30 }, { maxWidth: 252, maxHeight: INLINE_IMAGE_MAX_HEIGHT });
  assert.deepEqual(tiny, { width: 120, height: 90 });

  const extremeWide = fitChatImageBox({ width: 2000, height: 40 }, { maxWidth: 252, maxHeight: INLINE_IMAGE_MAX_HEIGHT });
  assert.deepEqual(extremeWide, { width: 252, height: 64 });

  const unknown = fitChatImageBox(null, { maxWidth: 252, maxHeight: INLINE_IMAGE_MAX_HEIGHT });
  assert.deepEqual(unknown, { width: 200, height: 150 });
});

test("createChatImageStore handles LRU eviction, priority ordering, deduplication, cancellation, retry, and account clear", async () => {
  const pngA = makePng(120, 90, [10, 20, 30]);
  const pngB = makePng(160, 100, [40, 50, 60]);
  const pngC = makePng(200, 150, [70, 80, 90]);
  const dataFor = buf => `data:image/png;base64,${buf.toString("base64")}`;

  const startedOrder = [];
  const gates = new Map();
  let shouldFail = false;

  const store = createChatImageStore(
    async req => {
      startedOrder.push(req.image.id);
      if (gates.has(req.image.id)) {
        await new Promise(resolve => gates.get(req.image.id).push(resolve));
      }
      if (shouldFail && req.image.id === "img-fail") throw new Error("网络异常");
      if (req.image.id === "img-a") return dataFor(pngA);
      if (req.image.id === "img-b") return dataFor(pngB);
      return dataFor(pngC);
    },
    { maxItems: 2, maxBytes: pngB.length + pngC.length + 32, maxConcurrent: 1 },
  );

  const mkReq = (scopeKey, id, priority) => ({
    scopeKey,
    hostId: "pc-1",
    botId: "bot-1",
    messageId: `msg-${id}`,
    image: { id, name: `${id}.png`, mimeType: "image/png" },
    priority,
  });

  // 1. Hold img-a while queueing img-low (priority 10) and img-high (priority 90), plus duplicate img-high and cancelled img-drop.
  gates.set("img-a", []);
  const seenA1 = [], seenA2 = [], seenLow = [], seenHigh = [], seenDrop = [];
  store.load(mkReq("s1", "img-a", 50), s => seenA1.push(s));
  store.load(mkReq("s1", "img-a", 60), s => seenA2.push(s)); // deduplicates onto in-flight job
  store.load(mkReq("s1", "img-b", 10), s => seenLow.push(s));
  store.load(mkReq("s1", "img-c", 90), s => seenHigh.push(s));
  const stopDrop = store.load(mkReq("s1", "img-drop", 100), s => seenDrop.push(s));
  stopDrop(); // removed from queue before ever starting

  assert.deepEqual(startedOrder, ["img-a"]);
  gates.get("img-a").forEach(r => r());
  gates.delete("img-a");

  await until(() => seenLow.at(-1)?.status === "ready" && seenHigh.at(-1)?.status === "ready");
  // img-c (priority 90) ran before img-b (priority 10); img-drop never ran.
  assert.deepEqual(startedOrder, ["img-a", "img-c", "img-b"]);
  assert.equal(seenA1.at(-1)?.entry.dimensions?.width, 120);
  assert.equal(seenA2.at(-1)?.entry.uri, seenA1.at(-1)?.entry.uri);

  // Cache capacity was 2 (img-c, img-b kept; img-a evicted).
  assert.equal(store.get("s1", "img-a"), undefined);
  assert.ok(store.get("s1", "img-c"));
  assert.ok(store.get("s1", "img-b"));

  // cancelScope clears queued jobs for that scope only.
  gates.set("img-hold", []);
  store.load(mkReq("s1", "img-hold", 100), () => {});
  const queuedOther = [];
  store.load(mkReq("s1", "img-queued-s1", 10), s => queuedOther.push(s));
  const queuedS2 = [];
  store.load(mkReq("s2", "img-c", 20), s => queuedS2.push(s));
  store.cancelScope("s1");
  gates.get("img-hold").forEach(r => r());
  gates.delete("img-hold");
  await until(() => queuedS2.at(-1)?.status === "ready");
  assert.equal(startedOrder.includes("img-queued-s1"), false);

  // Error + evict + retry recovery.
  shouldFail = true;
  const failStates = [];
  store.load(mkReq("s1", "img-fail", 50), s => failStates.push(s));
  await until(() => failStates.at(-1)?.status === "error");
  assert.equal(failStates.at(-1).message, "网络异常");
  shouldFail = false;
  store.evict("s1", "img-fail");
  const retryStates = [];
  store.load(mkReq("s1", "img-fail", 50), s => retryStates.push(s));
  await until(() => retryStates.at(-1)?.status === "ready");

  // clear() invalidates in-flight responses from prior account/session.
  gates.set("img-stale", []);
  const staleStates = [];
  store.load(mkReq("s1", "img-stale", 50), s => staleStates.push(s));
  store.clear();
  gates.get("img-stale").forEach(r => r());
  gates.delete("img-stale");
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(staleStates.some(s => s.status === "ready"), false);
  assert.equal(store.get("s1", "img-b"), undefined);
});

test("Android DeviceRelay auto-loads pure-image and image+text attachments with SHA-256 verification and LRU reuse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-inline-img-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "inline-img@example.test", password = "isolated-account";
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
    await until(() => connected, "phone relay connected");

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
    const host = (await until(() => online.find(h => h.online), "PC host online")).hostId;
    const listing = await link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previewVersion: 1, previews: true });
    const bot = listing.bots.find(b => b.id === "xiaocai");
    assert.ok(bot);

    const png1 = makePng(360, 240, [20, 100, 210]);
    const png2 = makePng(200, 320, [220, 90, 50]);
    const png3 = makePng(180, 180, [40, 170, 110]);

    await pc.command({
      type: "message.send-images",
      requestId: "seed-pure-single",
      botId: bot.id,
      threadId: bot.threadId,
      text: "",
      images: [{ name: "pure-single.png", data: png1.toString("base64") }],
    });
    await pc.command({
      type: "message.send-images",
      requestId: "seed-pure-multi",
      botId: bot.id,
      threadId: bot.threadId,
      text: "",
      images: [
        { name: "multi-1.png", data: png2.toString("base64") },
        { name: "multi-2.png", data: png3.toString("base64") },
      ],
    });
    await pc.command({
      type: "message.send-images",
      requestId: "seed-mixed",
      botId: bot.id,
      threadId: bot.threadId,
      text: "图文消息验证",
      images: [{ name: "mixed.png", data: png2.toString("base64") }],
    });

    const hist = await link.request(host, {
      kind: "command.fwd",
      requestId: randomUUID(),
      expectedEpoch: bot.ownerEpoch,
      command: { type: "message.history", requestId: randomUUID(), threadId: bot.threadId, limit: 10 },
    });
    assert.equal(hist.ok, true);
    const msgs = hist.event.messages;
    const pureSingle = msgs.find(m => m.requestId === "seed-pure-single");
    const pureMulti = msgs.find(m => m.requestId === "seed-pure-multi");
    const mixed = msgs.find(m => m.requestId === "seed-mixed");
    assert.ok(pureSingle?.images?.length === 1);
    assert.ok(pureMulti?.images?.length === 2);
    assert.ok(mixed?.images?.length === 1);
    assert.equal(mixed.text, "图文消息验证");

    let remoteLoads = 0;
    const store = createChatImageStore(async req => {
      remoteLoads++;
      return link.images.load(req.hostId, req.messageId, req.image);
    });
    const scopeKey = `${coordinatorUrl}:${host}:${bot.id}`;
    const loadOne = (msg, img) =>
      new Promise((resolve, reject) => {
        store.load(
          { scopeKey, hostId: host, botId: bot.id, messageId: msg.id, image: img, priority: msg.createdAt },
          state => {
            if (state.status === "ready") resolve(state.entry);
            else if (state.status === "error") reject(new Error(state.message));
          },
        );
      });

    const [entry1, entry2, entry3, entryMixed] = await Promise.all([
      loadOne(pureSingle, pureSingle.images[0]),
      loadOne(pureMulti, pureMulti.images[0]),
      loadOne(pureMulti, pureMulti.images[1]),
      loadOne(mixed, mixed.images[0]),
    ]);
    assert.equal(createHash("sha256").update(Buffer.from(entry1.uri.split(",")[1], "base64")).digest("hex"), pureSingle.images[0].id);
    assert.equal(createHash("sha256").update(Buffer.from(entry2.uri.split(",")[1], "base64")).digest("hex"), pureMulti.images[0].id);
    assert.equal(createHash("sha256").update(Buffer.from(entry3.uri.split(",")[1], "base64")).digest("hex"), pureMulti.images[1].id);
    assert.deepEqual(entry1.dimensions, { width: 360, height: 240 });
    assert.deepEqual(entry2.dimensions, { width: 200, height: 320 });
    assert.deepEqual(entry3.dimensions, { width: 180, height: 180 });
    assert.equal(entryMixed.uri, entry2.uri);
    assert.equal(remoteLoads, 3, "same SHA-256 image in mixed message reuses cached/deduped download");
  } finally {
    link?.stop();
    await pc?.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("apps/mobile/App.tsx renders chat images inline above text without 查看图片 button and keeps long-press menu", () => {
  const appSource = readMobileAppSource(mobileDir);
  assert.doesNotMatch(appSource, /查看图片/);
  assert.match(appSource, /<Image[\s\S]*?fadeDuration=\{0\}/);
  assert.match(appSource, /onPress=\{openPreview\}/);
  assert.match(appSource, /kind:\s*"chatImage"/);
  assert.match(appSource, /onLongPress=\{p\.onLongPress\}/);
  const bubbleStart = appSource.indexOf("function MobileMessageBubble(");
  const bubbleEnd = appSource.indexOf("function FloatingMessagePreview(");
  assert.ok(bubbleStart > 0 && bubbleEnd > bubbleStart);
  const bubbleSource = appSource.slice(bubbleStart, bubbleEnd);
  const imagesPos = bubbleSource.indexOf("<If when={hasImages()}>");
  const textPos = bubbleSource.indexOf("<If when={hasText()}>");
  assert.ok(imagesPos > 0 && textPos > imagesPos, "images must render above text inside MobileMessageBubble");
  assert.ok(appSource.includes("mobile-message-menu"));
  assert.ok(appSource.includes("FloatingMessagePreview"));
});
