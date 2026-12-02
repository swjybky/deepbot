import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import { CoordinatorServer } from "../../../packages/coordinator/src/server.ts";
import { DeepBotApp } from "../../../packages/agent/src/runtime/app.ts";
import { savedChatFilePath } from "../../../packages/agent/src/runtime/chat-files.ts";
import { createDeterministicTestModels } from "../../../packages/agent/test/multihost-models.ts";
import { loginDevice } from "../../../packages/agent/src/multihost/device-session.ts";
import { grantPeer } from "../../../packages/agent/src/multihost/control-wire.ts";
import { shareFixtureAccounts, startSharePeer } from "../../../tools/control/share-peer.mjs";
import { deviceIdentity, signChallenge } from "../ui/crypto.ts";
import { coordinatorPost, DeviceRelay } from "../ui/relay.ts";
import { applyDelta, applyHistory, idleProgress, progressLabel } from "../ui/reply-progress.ts";

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])) >>> 0, 0);
  return Buffer.concat([head, tag, data, crc]);
}

function largePng(width = 300, height = 300) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * stride + 1 + x * 4;
      raw[off] = (x + y) & 0xff;
      raw[off + 1] = (x * 3) & 0xff;
      raw[off + 2] = (y * 5) & 0xff;
      raw[off + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 0 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

async function until(fn) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("Peer state did not arrive");
}

test("a phone can register the first account and sign in again before any computer is online", async () => {
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "first@example.test", password = "isolated-account";
    const identity = await deviceIdentity("Android 手机");
    const post = coordinatorPost(coordinatorUrl);
    const sign = challenge => signChallenge(identity, challenge);
    const { inviteCode } = server.auth.createInvite({ email });
    const account = await loginDevice(identity, { coordinatorUrl, email, password, inviteCode }, post, sign);
    await post("/api/v1/auth/logout", {}, account.deviceToken);
    const login = await loginDevice(identity, { coordinatorUrl, email, password }, post, sign);
    assert.equal(login.accountId, account.accountId);
    assert.equal(login.hostId, account.hostId);
    assert.notEqual(login.deviceToken, account.deviceToken);
  } finally {
    await server.close();
  }
});

test("Android and a desktop share account discovery, forwarded writes, thread pushes, chunked reads and bulk images", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "phone@example.test", password = "isolated-account";
    server.auth.provisionAccount(email, password);
    const id = await deviceIdentity("Android 手机");
    const post = coordinatorPost(coordinatorUrl);
    const credentials = await loginDevice(id, { coordinatorUrl, email, password }, post, challenge => signChallenge(id, challenge));
    let online = [], connected = false, revoked = false;
    const packets = [];
    link = new DeviceRelay({ identity: id, credentials }, {
      directory(list) { online = list; connected = true; },
      shares() {}, shareRevoked() {},
      disconnected() { connected = false; },
      packet(from, packet) { packets.push({ from, packet }); },
      revoked() { revoked = true; },
    });
    link.start();
    await until(() => connected);
    assert.equal(server.auth.getDevice(credentials.accountId, id.hostId).shareVersion, 1);
    assert.equal(online.length, 0);
    assert.equal(await link.probe(), true, "the coordinator echoes a probe on the existing socket");
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
    pc = await DeepBotApp.open({ dataDir: join(dir, "pc"), provider: "test", modelId: "test-model", hostGuardEnv: env, multihost: { env },
      models: createDeterministicTestModels("PC").models, emit() {} });
    await pc.command({ type: "account.login", requestId: "pc-login", coordinatorUrl, email, password, deviceLabel: "PC" });
    const host = (await until(() => online.find(h => h.online))).hostId;
    const directory = () => link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previews: true });
    const listing = await directory();
    assert.equal(listing.kind, "directory.page");
    assert.ok(listing.canCreate && listing.bots.some(b => b.id === "xiaocai"));

    // Simulate a write whose old APK lost the receipt just before it was upgraded.
    const requestId = "mobile:phone-old:" + randomUUID();
    const botId = "bot-" + createHash("sha256").update(requestId).digest("hex").slice(0, 32);
    await pc.command({ type: "bot.upsert", requestId, bot: { id: botId, name: "Atlas", migratable: true } });
    const forward = (command, epoch) => link.request(host, { kind: "command.fwd", requestId: randomUUID(), command, expectedEpoch: epoch });
    const create = await forward({ type: "bot.create", requestId, name: "Atlas" });
    assert.ok(create.ok); assert.equal(create.botId, botId);
    const bot = (await directory()).bots.find(b => b.id === botId);
    const text = "hello from Android", command = { type: "message.send", requestId: "peer:" + randomUUID(), botId, threadId: bot.threadId, text };
    const watchId = randomUUID();
    const tail = await forward({ type: "message.history", requestId: watchId, threadId: bot.threadId, limit: 10 }, bot.ownerEpoch);
    assert.equal(tail.event.type, "message.history.loaded");
    assert.equal((await forward(command, bot.ownerEpoch + 1)).ok, false);
    assert.ok((await forward(command, bot.ownerEpoch)).ok);
    assert.ok((await forward(command, bot.ownerEpoch)).ok);
    assert.equal((await pc.ledgerSnapshot()).data.messages.filter(m => m.requestId === command.requestId && m.author.kind === "person").length, 1);
    await until(() => packets.some(({ packet: p }) => p.kind === "event.push" && p.stream.requestId === watchId && p.event.messages.some(m => m.text === text)));
    const query = await link.request(host, { kind: "panel.req", requestId: randomUUID(), botId, epoch: bot.ownerEpoch,
      query: { topic: "configuration", watch: "config-watch-test" } });
    assert.ok(query.kind === "panel.res" && query.result);

    const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    await pc.command({ type: "message.send-images", requestId: "pc-image", botId, threadId: bot.threadId, text: "from PC",
      images: [{ name: "pixel.png", data: png }] });
    const img = await until(() => packets.flatMap(({ packet: p }) => p.kind === "event.push" ? p.event.messages : []).find(m => m.requestId === "pc-image"));
    const data = await link.images.load(host, img.id, img.images[0]);
    assert.equal(createHash("sha256").update(Buffer.from(data.split(",")[1], "base64")).digest("hex"), img.images[0].id);

    // A large image exceeds a single relay frame. Lose the first receipt and replay the same pure-image write.
    const photo = largePng();
    assert.ok(photo.length > 256 * 1024);
    const upload = { type: "message.send-images", requestId: "peer:" + randomUUID(), text: "", botId, threadId: bot.threadId,
      images: [{ name: "phone.png", data: photo.toString("base64") }] };
    assert.equal((await forward(upload, bot.ownerEpoch + 1)).ok, false);
    assert.ok((await forward(upload, bot.ownerEpoch)).ok);
    link.stop(); link.start();
    await until(() => connected && online.some(d => d.hostId === host));
    assert.ok((await forward(upload, bot.ownerEpoch)).ok);
    const saved = (await pc.ledgerSnapshot()).data.messages.filter(m => m.requestId === upload.requestId && m.author.kind === "person");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].text, "");
    assert.equal(saved[0].images[0].name, "phone.png");
    const bytes = Buffer.from((await link.images.load(host, saved[0].id, saved[0].images[0])).split(",")[1], "base64");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), saved[0].images[0].id);

    const document = Buffer.from("<p>隔离文件</p>".repeat(28_000));
    const fileUpload = {
      ...upload, type: "message.send-files", requestId: "peer:" + randomUUID(),
      files: [{ name: "说明.html", data: document.toString("base64") }],
    };
    assert.ok((await forward(fileUpload, bot.ownerEpoch)).ok);
    const fileMsg = (await pc.ledgerSnapshot()).data.messages.find(m => m.requestId === fileUpload.requestId);
    assert.deepEqual(readFileSync(savedChatFilePath(pc.workspaceOf(botId), fileMsg.files[0])), document);
    assert.equal(fileMsg.images[0].id, saved[0].images[0].id);

    const long = "跨设备正文".repeat(26000);
    await pc.mutate(l => { l.data.messages.push({ id: "long", threadId: bot.threadId, author: { kind: "person", id: "me" },
      kind: "text", text: long, createdAt: Date.now(), requestId: "long" }); });
    link.stop(); link.start();
    await until(() => connected && online.some(d => d.hostId === host));
    await directory();
    const reloaded = await forward({ type: "message.history", requestId: randomUUID(), threadId: bot.threadId, limit: 10 }, bot.ownerEpoch);
    assert.equal(reloaded.event.messages.find(m => m.id === "long").text, long);
    await pc.command({ type: "host.revoke", requestId: "revoke-phone", hostId: id.hostId });
    await until(() => revoked);
  } finally {
    link?.stop(); await pc?.close(); await server.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("the phone follows the owner's reply progress in the PC's order and drops it on switch and end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-progress-"));
  const server = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  const gate = () => { let open; const promise = new Promise(r => { open = r; }); return { promise, open }; };
  const tools = gate(), answer = gate();
  const pcEvents = [];
  let pc, link;
  try {
    const { baseUrl: coordinatorUrl } = await server.start();
    const email = "progress@example.test", password = "isolated-account";
    server.auth.provisionAccount(email, password);
    const id = await deviceIdentity("Android 手机");
    const credentials = await loginDevice(id, { coordinatorUrl, email, password }, coordinatorPost(coordinatorUrl), challenge => signChallenge(id, challenge));
    let online = [], connected = false;
    const packets = [];
    link = new DeviceRelay({ identity: id, credentials }, {
      directory(list) { online = list; connected = true; },
      shares() {}, shareRevoked() {},
      disconnected() { connected = false; },
      packet(from, packet) { packets.push({ from, packet }); },
      revoked() {},
    });
    link.start();
    await until(() => connected);
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guard") };
    const script = async ({ prompt, toolResults }) => {
      if (!prompt.includes("进度验证")) return undefined;
      if (toolResults === 0) {
        await tools.promise;
        return [{ type: "toolCall", id: "c1", name: "current_time", arguments: {} }, { type: "toolCall", id: "c2", name: "say", arguments: { secret: "KEEP-ON-PC" } }];
      }
      await answer.promise;
      return [{ type: "text", text: "进度验证完成" }];
    };
    pc = await DeepBotApp.open({ dataDir: join(dir, "pc"), provider: "test", modelId: "test-model", hostGuardEnv: env, multihost: { env },
      models: createDeterministicTestModels("PC", { script }).models, emit(e) { pcEvents.push(e); } });
    await pc.command({ type: "account.login", requestId: "pc-login", coordinatorUrl, email, password, deviceLabel: "PC" });
    const host = (await until(() => online.find(h => h.online))).hostId;
    const listing = await link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previews: true });
    const bot = listing.bots.find(b => b.id === "xiaocai");
    const forward = command => link.request(host, { kind: "command.fwd", requestId: randomUUID(), command, expectedEpoch: bot.ownerEpoch });
    const watchThread = async () => {
      const watchId = randomUUID();
      const page = await forward({ type: "message.history", requestId: watchId, threadId: bot.threadId, limit: 10 });
      assert.equal(page.event.type, "message.history.loaded");
      return { watchId, page, progress: applyHistory(idleProgress, page.seq, page.event) };
    };
    const view = (p) => [progressLabel(p), ...p.tools.map(t => `${t.name}:${t.state}`)].join(" ");
    const phone = await watchThread();
    assert.equal(phone.progress.typing, false);
    const timeline = [];
    let seen = 0;
    const follow = () => {
      for (; seen < packets.length; seen++) {
        const { packet: p } = packets[seen];
        if (p.kind !== "event.push" || p.stream?.requestId !== phone.watchId || p.event.type !== "thread.delta") continue;
        assert.equal(p.event.threadId, bot.threadId);
        phone.progress = applyDelta(phone.progress, p.seq, p.event);
        if (timeline.at(-1) !== view(phone.progress)) timeline.push(view(phone.progress));
      }
      return timeline.at(-1) ?? "";
    };
    assert.ok((await forward({ type: "message.send", requestId: "peer:" + randomUUID(), botId: bot.id, threadId: bot.threadId, text: "进度验证" })).ok);
    await until(() => follow() === "正在思考");
    tools.open();
    await until(() => follow() === "正在思考 current_time:done say:failed");

    // A second viewer opening mid-reply starts from the page's run state.
    const late = await watchThread();
    assert.equal(view(late.progress), "正在思考 current_time:done say:failed");
    assert.equal(progressLabel(applyHistory(idleProgress, late.page.seq, { typing: true })), "正在处理");
    phone.watchId = late.watchId; phone.progress = late.progress; seen = packets.length;
    answer.open();
    await until(() => packets.some(({ packet: p }) => p.kind === "event.push" && p.event.messages?.some(m => m.text === "进度验证完成")) && follow() === "");
    assert.ok(!JSON.stringify(packets).includes("KEEP-ON-PC"), "tool arguments stay on the owner");

    // The phone shows the same words in the same order as the owner's desktop.
    const pcTimeline = [];
    for (const e of pcEvents) {
      if (e.type !== "thread.delta" || e.threadId !== bot.threadId) continue;
      const v = view(applyDelta(idleProgress, 0, e));
      if (pcTimeline.at(-1) !== v) pcTimeline.push(v);
    }
    const order = list => list.map(v => v.split(" ")[0]).filter((v, i, a) => v !== a[i - 1]);
    const phoneOrder = order([...timeline, ""]);
    const pcOrder = order(pcTimeline);
    assert.deepEqual(phoneOrder.slice(0, -1), pcOrder.slice(0, phoneOrder.length - 1), `${phoneOrder} vs ${pcOrder}`);
    assert.equal(pcOrder.at(-1), "");

    // After switching away the owner stops pushing the old thread.
    await link.send(host, { kind: "thread.unwatch", threadId: bot.threadId });
    // thread.unwatch has no receipt; a directory round trip on the same channel orders it on the owner.
    await link.request(host, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1, previews: true });
    const before = packets.length;
    await pc.command({ type: "message.send", requestId: "pc-after-switch", botId: bot.id, threadId: bot.threadId, text: "切走以后" });
    await until(async () => (await pc.ledgerSnapshot()).data.messages.some(m => m.author.kind === "bot" && m.text.includes("切走以后")));
    assert.ok(!packets.slice(before).some(({ packet: p }) => p.kind === "event.push" && p.event.threadId === bot.threadId));
  } finally {
    tools.open(); answer.open();
    link?.stop(); await pc?.close(); await server.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("Android discovers a grant redeemed on the guest desktop and uses only that Bot until revocation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deepbot-android-share-"));
  let fixture, desktop, phone;
  try {
    fixture = await startSharePeer(dir, { role: "owner", port: 0, native: true });
    const { coordinatorUrl } = fixture.localLogin;
    const guest = shareFixtureAccounts.guest, desktopEvents = [];
    const env = { DEEPBOT_HOST_GUARD_DIR: join(dir, "guest-guard") };
    desktop = await DeepBotApp.open({ dataDir: join(dir, "guest"), hostGuardEnv: env, multihost: { env },
      models: createDeterministicTestModels("guest desktop").models, provider: "test", modelId: "test-model", emit: event => desktopEvents.push(event) });
    await desktop.command({ type: "account.login", requestId: "desktop-login", coordinatorUrl, ...guest });

    const invite = await fixture.createInvite();
    assert.ok(invite?.link);
    await desktop.command({ type: "share.redeem", requestId: "desktop-import", link: invite.link });
    const imported = desktopEvents.find(e => e.type === "share.redeemed" && e.requestId === "desktop-import");
    assert.ok(imported?.grant);

    const identity = await deviceIdentity("Android 手机");
    const credentials = await loginDevice(identity, { coordinatorUrl, ...guest }, coordinatorPost(coordinatorUrl), challenge => signChallenge(identity, challenge));
    const packets = [];
    let received = [], peers = [], revoked;
    phone = new DeviceRelay({ identity, credentials }, {
      directory(list) { peers = list; },
      shares(entries) { received = entries; },
      shareRevoked(grant) { revoked = grant; },
      packet(host, packet) { packets.push({ host, packet }); },
      disconnected() {}, revoked() {},
    });
    phone.start();
    const { grant, card, home } = await until(() => received.find(entry => entry.grant.grantId === imported.grant.grantId));
    assert.equal(card.name, fixture.bot.name);
    assert.equal(grant.guestAccountId, credentials.accountId);
    assert.ok(!peers.some(pc => pc.hostId === home.hostId));

    const peer = grantPeer(grant.grantId);
    const list = () => phone.request(peer, { kind: "directory.sync.req", requestId: randomUUID(), directoryVersion: 2, panelVersion: 1 });
    const directory = await list();
    assert.equal(directory.kind, "share.directory.res");
    assert.equal(directory.bot.id, grant.botId);
    assert.equal(directory.bot.ownerEpoch, home.ownerEpoch);
    const { id: botId, threadId } = directory.bot;
    const forward = command => phone.request(peer, { kind: "command.fwd", requestId: randomUUID(), expectedEpoch: home.ownerEpoch, command });
    const watchId = randomUUID();
    const history = await forward({ type: "message.history", requestId: watchId, threadId, limit: 10 });
    assert.equal(history.event?.type, "message.history.loaded");
    const previous = history.event.messages.find(m => m.text === fixture.history.text);
    assert.ok(previous?.images?.length);
    assert.ok((await phone.images.load(peer, previous.id, previous.images[0])).startsWith("data:image/png;base64,"));
    const panel = await phone.request(peer, { kind: "panel.req", requestId: randomUUID(), botId, epoch: home.ownerEpoch,
      query: { topic: "configuration", watch: randomUUID() } });
    assert.ok(panel.kind === "panel.res" && panel.result);

    const sendId = "peer:" + randomUUID(), text = "Android shares the desktop conversation";
    assert.ok((await forward({ type: "message.send", requestId: sendId, botId, threadId, text })).ok);
    const pushed = await until(() => packets.find(p => p.host === peer && p.packet.kind === "event.push" && p.packet.stream?.requestId === watchId &&
      p.packet.event.messages?.some(m => m.text === text)));
    assert.equal(pushed.packet.fromHostId, peer);
    assert.equal(pushed.packet.event.messages.find(m => m.text === text).author.id, `acct:${credentials.accountId}`);
    const denied = await forward({ type: "message.history", requestId: randomUUID(), threadId: "dm:xiaocai", limit: 10 });
    assert.equal(denied.code, "SHARE_OWNER_ONLY");

    await fixture.peer.command({ type: "share.revoke", requestId: "owner-revoke", grantId: grant.grantId });
    await until(() => revoked?.grantId === grant.grantId && !received.length);
    await assert.rejects(list());
    phone.stop();
    received = null;
    phone.start();
    await until(() => received);
    assert.equal(received.length, 0);
    await assert.rejects(list());
  } finally {
    phone?.stop(); await desktop?.close(); await fixture?.close(); rmSync(dir, { recursive: true, force: true });
  }
});
