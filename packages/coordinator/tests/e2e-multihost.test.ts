import assert from "node:assert/strict";
import { createHash, createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { buildAuthChallengeMessage } from "../src/auth.ts";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { CoordinatorServer } from "../src/server.ts";
import { DeepBotApp } from "../../agent/src/runtime/app.ts";
import type { AgentMessage } from "../../agent/src/protocol.ts";
import type { ControlPacket } from "../../agent/src/multihost/types.ts";
import { changed } from "../../agent/src/work/ledger.ts";
import { createDeterministicTestModels } from "../../agent/test/multihost-models.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function eventually(check: () => unknown | Promise<unknown>, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (err) {
      lastErr = err;
    }
    await sleep(30);
  }
  throw new Error(`Timeout waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

test("desktop Alpha/Beta caching and real relay reconnect never emit an empty Alpha snapshot", async t => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-e2e-sync-"));
  const coord = new CoordinatorServer({ dbPath: ":memory:", host: "127.0.0.1", port: 0 });
  const apps: DeepBotApp[] = [], snapshots: Extract<AgentMessage, { type: "snapshot" }>[] = [];
  t.after(async () => {
    for (const app of apps) await app.close();
    await coord.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { baseUrl: coordinatorUrl } = await coord.start();
  const email = "sync@example.test", password = "synthetic-only";
  coord.auth.provisionAccount(email, password);
  const open = async (name: string) => {
    const env = { DEEPBOT_HOST_GUARD_DIR: join(root, "guard-" + name) };
    const app = await DeepBotApp.open({ dataDir: join(root, name), models: createDeterministicTestModels(name).models,
      provider: "test", modelId: "test-model", hostGuardEnv: env, multihost: { env },
      emit: e => { if (name === "viewer" && e.type === "snapshot") snapshots.push(e); } });
    apps.push(app);
    return app;
  };
  const owner = await open("owner");
  for (const id of ["alpha", "beta"]) await owner.command({ type: "bot.upsert", requestId: "seed-" + id, bot: { id, name: id } });
  await owner.mutate(l => {
    for (const [id, count] of [["alpha", 61], ["beta", 24]] as const) for (let i = 1; i <= count; ++i) {
      l.data.messages.push({ id: `${id}-${i}`, threadId: `dm:${id}`, kind: "text", author: { kind: "bot", id }, text: `Msg-${i}`, createdAt: i, requestId: `fixture:${id}-${i}` });
    }
    changed(l);
  });
  const viewer = await open("viewer");
  for (const [app, requestId] of [[owner, "owner"], [viewer, "viewer"]] as const)
    await app.command({ type: "account.login", requestId, coordinatorUrl, email, password, deviceLabel: requestId });
  const host = owner.multihost.hostId;
  await eventually(() => viewer.multihost["peerDirectoryProofs"].has(host), "viewer negotiates v1 directory");
  const packets: { direction: "rx" | "tx"; kind: string; jsonBytes: number; mode?: string; msgCount?: number }[] = [];
  const viewerRelay = viewer.multihost["relay"]!, ownerRelay = owner.multihost["relay"]!;
  const count = (direction: "rx" | "tx", p: ControlPacket) => {
    const history = p.kind === "command.res" && p.event?.type === "message.history.loaded" ? p.event : undefined;
    packets.push({ direction, kind: p.kind, jsonBytes: Buffer.byteLength(JSON.stringify(p)),
      ...(history?.mode ? { mode: history.mode, msgCount: history.mode === "unchanged" ? 0 : history.messages.length } : {}) });
  };
  for (const [relay, direction] of [[ownerRelay, "tx"], [viewerRelay, "rx"]] as const) {
    const send = relay.sendControlPacket.bind(relay);
    t.mock.method(relay, "sendControlPacket", (to: string, packet: ControlPacket, id?: string) => { count(direction, packet); return send(to, packet, id); });
  }
  const projected = (id: string) => snapshots.at(-1)?.snapshot.bots.find(b => b.homeHostId === host && b.name === id)?.threadId;
  const alpha = projected("alpha"), beta = projected("beta");
  assert.ok(alpha && beta);
  const tailCount = (thread: string) => snapshots.at(-1)?.snapshot.messages.filter(m => m.threadId === thread).length;
  await viewer.command({ type: "message.history", threadId: alpha, requestId: "alpha-open" });
  await eventually(() => tailCount(alpha) === 10, "Alpha visible");
  await viewer.command({ type: "message.history.close", threadId: alpha, requestId: "alpha-close" });
  await viewer.command({ type: "message.history", threadId: beta, requestId: "beta-open" });
  await eventually(() => tailCount(beta) === 10, "Beta visible");
  assert.equal(tailCount(alpha), 10);
  await viewer.command({ type: "message.history.close", threadId: beta, requestId: "beta-close" });
  const switched = packets.length, snapshotsBefore = snapshots.length;
  await viewer.command({ type: "message.history", threadId: alpha, requestId: "alpha-reopen" });
  assert.ok(packets.slice(switched).some(p => p.mode === "unchanged" && p.msgCount === 0));
  assert.equal(snapshots.length, snapshotsBefore, "unchanged re-entry does not re-project messages");

  const reconnect = packets.length;
  viewerRelay["controlWs"]!.close(1000, "isolated reconnect fixture");
  await eventually(() => packets.slice(reconnect).some(p => p.kind === "directory.unchanged") &&
    packets.slice(reconnect).some(p => p.mode === "unchanged"), "directory and followed window resume via unchanged");
  await eventually(() => snapshots.at(-1)?.snapshot.account?.connected, "reconnect projected online");
  const reconnectSnapshots = snapshots.slice(snapshotsBefore).map(e => ({
    seq: e.seq, msgCount: e.snapshot.messages.filter(m => m.threadId === alpha).length,
  }));
  assert.ok(reconnectSnapshots.length > 0);
  assert.ok(reconnectSnapshots.every(s => s.msgCount === 10), JSON.stringify(reconnectSnapshots));
  t.diagnostic(JSON.stringify({ switched: packets.slice(switched, reconnect), reconnect: packets.slice(reconnect), reconnectSnapshots }));
});

test("E2E multi-machine closed loop: login, remote browse/pagination/image, single-host dispatch, right-click migration & reboot continuity", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-e2e-full-"));
  const coordDir = join(root, "coordinator");
  const hostADir = join(root, "host-a");
  const hostBDir = join(root, "host-b");
  const guardADir = join(root, "guard-a");
  const guardBDir = join(root, "guard-b");
  mkdirSync(coordDir, { recursive: true });
  mkdirSync(hostADir, { recursive: true });
  mkdirSync(hostBDir, { recursive: true });

  const cleanupTargets: { coord?: CoordinatorServer; appA?: DeepBotApp; appB?: DeepBotApp } = {};
  t.after(async () => {
    await cleanupTargets.appA?.close().catch(() => {});
    await cleanupTargets.appB?.close().catch(() => {});
    await cleanupTargets.coord?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  const coord = new CoordinatorServer({ dbPath: join(coordDir, "coordinator.sqlite"), singleAccount: true });
  cleanupTargets.coord = coord;
  let maxFrameBytes = 0;
  let chunkFrames = 0;
  const closeCodes: number[] = [];
  await coord.start();
  const inviteA = coord.auth.createInvite({ email: "user@example.com" });

  const eventsA: AgentMessage[] = [];
  const eventsB: AgentMessage[] = [];
  const envA = { DEEPBOT_HOST_GUARD_DIR: guardADir };
  const envB = { DEEPBOT_HOST_GUARD_DIR: guardBDir };
  let modelsA = createDeterministicTestModels("HOST_A");
  let modelsB = createDeterministicTestModels("HOST_B");

  let appA = await DeepBotApp.open({
    dataDir: hostADir,
    models: modelsA.models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: envA,
    multihost: { env: envA },
    emit: (e) => eventsA.push(e),
  });
  cleanupTargets.appA = appA;
  let appB = await DeepBotApp.open({
    dataDir: hostBDir,
    models: modelsB.models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: envB,
    multihost: { env: envB },
    emit: (e) => eventsB.push(e),
  });
  cleanupTargets.appB = appB;

  // 1. Invite-register Host A and log in Host B under the same account.
  await appA.command({
    type: "account.login",
    requestId: "login-a",
    coordinatorUrl: coord.baseUrl,
    email: "user@example.com",
    password: "strong-pass-123",
    inviteCode: inviteA.inviteCode,
    deviceLabel: "Office Linux",
  });
  await appB.command({
    type: "account.login",
    requestId: "login-b",
    coordinatorUrl: coord.baseUrl,
    email: "user@example.com",
    password: "strong-pass-123",
    deviceLabel: "Travel Laptop",
  });

  await eventually(() => {
    const snapA = eventsA.filter((e) => e.type === "snapshot").at(-1);
    const snapB = eventsB.filter((e) => e.type === "snapshot").at(-1);
    return snapA?.type === "snapshot" && snapA.snapshot.hosts?.length === 2 &&
      snapB?.type === "snapshot" && snapB.snapshot.hosts?.length === 2;
  }, "both hosts discover each other");

  for (const socket of coord["controlWss"].clients) {
    socket.on("message", (raw: Buffer) => {
      maxFrameBytes = Math.max(maxFrameBytes, raw.length);
      if (JSON.parse(raw.toString()).envelope?.purpose === "ctrl:control.chunk") chunkFrames++;
    });
    socket.on("close", (code: number) => closeCodes.push(code));
  }
  const projected = `peer/${appA.multihost.hostId}/`;
  await eventually(() => eventsB.filter(e => e.type === "snapshot").at(-1)?.snapshot.bots.some(b => b.id === projected + "xiaocai"), "both pre-login xiaocai records visible");
  const catalogue = await appA.multihost.buildLocalPeerView();
  const template = catalogue.bots.find(b => b.id === "xiaocai")!;
  const manyBots = Array.from({ length: 1200 }, (_, n) => ({ ...template, id: "list-" + n, threadId: "dm:list-" + n, name: "目录条目" + n }));
  appA.multihost["relay"]!.sendControlPacket(appB.multihost.hostId, { kind: "snapshot.sync.res", directoryVersion: 2,
    requestId: "large-catalogue", snapshot: { ...catalogue, bots: manyBots } });
  await eventually(() => eventsB.some(e => e.type === "snapshot" && e.snapshot.bots.some(b => b.id === projected + "list-1199")), "all 1200 directory entries reassembled");
  await appB.multihost.syncPeerSnapshot(appA.multihost.hostId);
  for (const [app, text] of [[appA, "only-A"], [appB, "only-B"]] as const) {
    await app.mutate(l => { l.data.messages.push({ id: "same-old-id", threadId: "dm:xiaocai", author: { kind: "person", id: "me" }, kind: "text", text, createdAt: 1, requestId: "legacy" }); });
  }
  for (const [threadId, expected] of [[projected + "dm:xiaocai", "only-A"], ["dm:xiaocai", "only-B"]]) {
    const requestId = `legacy-read-${expected}`;
    await appB.command({ type: "message.history", threadId: threadId!, requestId });
    const page = eventsB.find(e => e.type === "message.history.loaded" && e.requestId === requestId);
    assert.ok(page?.type === "message.history.loaded");
    assert.equal(page.messages.at(-1)?.text, expected);
    assert.equal(page.messages.at(-1)?.id, (expected === "only-A" ? projected : "") + "same-old-id");
  }
  await appB.command({ type: "message.send", botId: projected + "xiaocai", threadId: projected + "dm:xiaocai", text: "给原宿主", requestId: "legacy-send" });
  assert.ok((await appA.ledgerSnapshot()).data.messages.some(m => m.requestId === "legacy-send"));
  assert.ok(!(await appB.ledgerSnapshot()).data.messages.some(m => m.requestId === "legacy-send"));

  // Test device revocation (Host C) using real PoP challenge + verify revoked host cannot relogin even with original signPrivKey.
  const edC = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" } });
  const xC = generateKeyPairSync("x25519", { publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" } });
  const signPubC = edC.publicKey.toString("base64");
  const boxPubC = xC.publicKey.toString("base64");
  const fpC = createHash("sha256").update(edC.publicKey).digest("hex").slice(0, 16);
  const cBase = {
    email: "user@example.com",
    password: "strong-pass-123",
    hostId: "host-revoked",
    deviceId: "dev-revoked",
    label: "Temp Device",
    platform: "linux",
    signPubKey: signPubC,
    boxPubKey: boxPubC,
    pubKeyFingerprint: fpC,
  };
  const chC = await coord.auth.issueAuthChallenge({ ...cBase, purpose: "login" });
  const sigC = sign(null, buildAuthChallengeMessage(chC), createPrivateKey({ key: edC.privateKey, format: "der", type: "pkcs8" })).toString("base64");
  const regC = await coord.auth.loginDevice({ ...cBase, challengeId: chC.challengeId, signature: sigC });
  await appA.command({ type: "host.revoke", requestId: "revoke-c", hostId: "host-revoked" });
  const revokedRes = await fetch(new URL("/api/v1/leases", coord.baseUrl), {
    headers: { authorization: `Bearer ${regC.deviceToken}` },
  });
  assert.equal(revokedRes.status, 401, "revoked device token rejected with 401");
  const revokedReloginRes = await fetch(new URL("/api/v1/auth/challenge", coord.baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...cBase, purpose: "login" }),
  });
  assert.equal(revokedReloginRes.status, 403);
  assert.equal(((await revokedReloginRes.json()) as { code: string }).code, "DEVICE_REVOKED");

  // 2. Create colliding conversations/entries on Host B first so IDs differ from Host A.
  await appB.command({ type: "bot.upsert", requestId: "b-pad-1", bot: { id: "b-pad", name: "Pad Bot B" } });
  await appB.command({ type: "message.send", requestId: "b-pad-msg-1", botId: "b-pad", threadId: "dm:b-pad", text: "collision padding 1" });
  await appB.command({ type: "message.send", requestId: "b-pad-msg-2", botId: "b-pad", threadId: "dm:b-pad", text: "collision padding 2" });
  await eventually(async () => (await appB.ledgerSnapshot()).data.messages.some(m => m.author.kind === "bot" && m.threadId === "dm:b-pad"), "B pad message");

  // 3. Create supervisor `sup-stay` + migratable `bot-alpha` on Host A, with shared PNG + exclusive PNG + 46 msgs + memory + rule + routine + workspace file.
  await appA.command({ type: "bot.upsert", requestId: "create-alpha", bot: { id: "bot-alpha", name: "AlphaBot" } });
  await appA.command({
    type: "bot.upsert",
    requestId: "create-sup",
    bot: { id: "sup-stay", name: "StaySupervisor", supervisor: true, memberBotIds: ["bot-alpha"] },
  });

  const sharedPng = makeSolidPng(8, 8, [255, 0, 0]).toString("base64");
  const exclusivePng = makeSolidPng(8, 8, [0, 255, 0]).toString("base64");
  await appA.command({
    type: "message.send-images",
    requestId: "img-shared-stay",
    botId: "sup-stay",
    threadId: "dm:sup-stay",
    text: "shared ref on stay",
    images: [{ name: "shared.png", data: sharedPng }],
  });
  await appA.command({
    type: "message.send-images",
    requestId: "img-shared-alpha",
    botId: "bot-alpha",
    threadId: "dm:bot-alpha",
    text: "shared ref on alpha",
    images: [{ name: "shared.png", data: sharedPng }],
  });
  await appA.command({
    type: "message.send-images",
    requestId: "img-exclusive-alpha",
    botId: "bot-alpha",
    threadId: "dm:bot-alpha",
    text: "exclusive on alpha",
    images: [{ name: "excl.png", data: exclusivePng }],
  });

  await appA.command({
    type: "memory.upsert",
    requestId: "mem-alpha",
    memory: { id: "m-bun", botId: "bot-alpha", text: "用户偏好：Bun运行脚本_SECRET_CHAT_MARKER", sourceMessageIds: [], revision: 1 },
  });
  await appA.command({
    type: "rule.upsert",
    requestId: "rule-alpha",
    rule: { id: "r-1", botId: "bot-alpha", name: "Build Rule", match: { keywords: ["构建"] }, assignee: "self", askFirst: false, enabled: true, confirmed: true },
  });

  // Add 46 archived+live messages so overflow chunking (>40) triggers cleanly.
  await appA.mutate(async (l, tx) => {
    for (let i = 1; i <= 46; i += 1) {
      l.data.messages.push({
        id: `alpha-seed-${String(i).padStart(3, "0")}`,
        threadId: "dm:bot-alpha",
        author: i % 2 === 0 ? { kind: "bot", id: "bot-alpha" } : { kind: "person", id: "me" },
        kind: "text",
        text: `SEED_HISTORY_${i}_CONFIDENTIAL_BODY` + (i === 8 ? "长".repeat(110_000) : ""),
        createdAt: 1000 + i,
        requestId: `seed-req-${i}`,
      });
    }
    const { workspaceOf } = { workspaceOf: (id: string) => appA.workspaceOf(id) };
    writeFileSync(join(workspaceOf("bot-alpha"), "notes.md"), "# Important Workspace Data\n");
    void tx;
  });
  // Trigger overflow archive cleanly via a normal command / save.
  await appA.command({ type: "message.send", requestId: "alpha-trigger-live", botId: "bot-alpha", threadId: "dm:bot-alpha", text: "HELLO_ON_HOST_A" });
  await eventually(async () => {
    const { data } = await appA.ledgerSnapshot();
    return data.messages.some(m => m.threadId === "dm:bot-alpha" && m.author.kind === "bot" && m.text.includes("[HOST_A")) && !data.typing["dm:bot-alpha"];
  }, "alpha finished initial turn on Host A");

  // Trigger a completed work item on Host A to verify work history & artifact retention across migration.
  const createdWork = await appA.createWork(
    "bot-alpha",
    { title: "Host A Work", goal: "Produce file on Host A", criteria: ["ok"], assignee: "self" },
    "work-a-1",
  );
  await eventually(() => {
    const snapA = eventsA.filter((e) => e.type === "snapshot").at(-1);
    const w = snapA?.type === "snapshot" ? snapA.snapshot.works.find((x) => x.id === createdWork.id) : undefined;
    return w && w.phase !== "queued";
  }, "work started on A");
  await appA.command({ type: "work.cancel", requestId: "cancel-work-a-1", workId: createdWork.id });
  await eventually(() => {
    const snapA = eventsA.filter((e) => e.type === "snapshot").at(-1);
    const w = snapA?.type === "snapshot" ? snapA.snapshot.works.find((x) => x.id === createdWork.id) : undefined;
    return w?.state === "ended";
  }, "work settled ended before migration");

  // Discovery contains directory metadata only. Opening a chat pulls the tail, then cursor pages.
  await eventually(() => eventsB.filter(e => e.type === "snapshot").at(-1)?.snapshot.bots.some(b => b.id === "bot-alpha" && b.ownershipStatus === "remote_online"), "discover alpha");
  const snapBPre = eventsB.filter(e => e.type === "snapshot").at(-1)!.snapshot;
  assert.deepEqual(snapBPre.messages.filter(m => m.threadId === "dm:bot-alpha"), []);
  const histEv = { messages: [] as typeof snapBPre.messages };
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    const requestId = `b-page-${page}`;
    await appB.command({ type: "message.history", requestId, threadId: "dm:bot-alpha", ...(cursor ? { beforeMessageId: cursor } : {}), limit: 40 });
    const result = eventsB.find(e => e.type === "message.history.loaded" && e.requestId === requestId);
    assert.ok(result?.type === "message.history.loaded");
    assert.ok(result.messages.length <= 10);
    if (!page) assert.equal(result.messages.length, 10);
    histEv.messages.unshift(...result.messages);
    if (!result.hasMore) break;
    assert.ok(result.nextCursor && result.nextCursor !== cursor && page < 20);
    cursor = result.nextCursor;
  }
  assert.equal(new Set(histEv.messages.map(m => m.id)).size, histEv.messages.length);
  assert.ok(histEv.messages.some(m => m.text.includes("SEED_HISTORY_1_")));
  assert.ok(histEv.messages.some(m => m.text.endsWith("长".repeat(110_000))), "large single persisted message reassembled intact");
  assert.ok(chunkFrames > 1 && maxFrameBytes <= 256 * 1024 && !closeCodes.includes(1009));
  t.diagnostic(JSON.stringify({ largeMessageBytes: 330000, maxFrameBytes, chunkFrames, closeCodes, historyRows: histEv.messages.length }));
  const imgMsgOnB =
    snapBPre.messages.find((m) => m.threadId === "dm:bot-alpha" && m.images?.length) ??
    histEv.messages.find((m) => m.images?.length)!;
  assert.ok(imgMsgOnB, "found image message on Host B (live or paginated archive)");
  const exclusiveSha = createHash("sha256").update(Buffer.from(exclusivePng, "base64")).digest("hex");
  const stayMsgs = (eventsA.filter((e) => e.type === "snapshot").at(-1) as Extract<AgentMessage, { type: "snapshot" }>).snapshot.messages.filter((m) => m.threadId === "dm:sup-stay");
  const actualSharedSha = stayMsgs[0]!.images![0]!.id;
  const exclusiveAlphaMsg = [...snapBPre.messages, ...histEv.messages].find((m) => m.threadId === "dm:bot-alpha" && m.images?.some((img) => img.id !== actualSharedSha));
  const actualExclSha = exclusiveAlphaMsg!.images!.find((img) => img.id !== actualSharedSha)!.id;
  void exclusiveSha;
  await appB.command({
    type: "message.image",
    requestId: "b-img-1",
    messageId: imgMsgOnB.id,
    imageId: imgMsgOnB.images![0]!.id,
    delivery: "data",
  });
  await eventually(() => eventsB.some((e) => e.type === "message.image.loaded" && e.requestId === "b-img-1"), "Host B streams binary image via /ws/v1/bulk");

  for (const type of ["message.open-file", "message.reveal-file"] as const) {
    await assert.rejects(
      appB.command({ type, requestId: `blocked-${type}`, messageId: imgMsgOnB.id, path: "/tmp/x.txt" }),
      /不能在本机直接打开/,
    );
  }

  // Remote chat from Host B -> runs ONLY on Host A!
  const bRequestsBefore = modelsB.requests.length;
  await appB.command({
    type: "message.send",
    requestId: "b-remote-send",
    botId: "bot-alpha",
    threadId: "dm:bot-alpha",
    text: "REMOTE_CMD_FROM_B",
  });
  await eventually(() => {
    const snapB = eventsB.filter((e) => e.type === "snapshot").at(-1);
    const received = eventsB.some(e => e.type === "thread.delta" && e.threadId === "dm:bot-alpha" && e.messages.some(m => m.text.includes("[HOST_A") && m.text.includes("REMOTE_CMD_FROM_B")));
    return received || Boolean(snapB?.type === "snapshot" && snapB.snapshot.messages.some(m => m.threadId === "dm:bot-alpha" && m.text.includes("[HOST_A") && m.text.includes("REMOTE_CMD_FROM_B")));
  }, "remote command executed strictly on Host A and delta arrived on Host B");
  assert.equal(modelsB.requests.length, bRequestsBefore, "Host B model was NEVER invoked for remote Bot!");

  // Verify Coordinator SQLite contains zero plaintext chat, memory, or model credentials.
  const coordDbRaw = readFileSync(join(coordDir, "coordinator.sqlite")).toString("utf8");
  assert.equal(coordDbRaw.includes("CONFIDENTIAL_BODY"), false, "coordinator never persists chat body");
  assert.equal(coordDbRaw.includes("SECRET_CHAT_MARKER"), false, "coordinator never persists memory");
  assert.equal(coordDbRaw.includes("SECRET-MODEL-KEY-DO-NOT-LEAK"), false, "coordinator never persists model keys");

  // 4.5 Verify Host A logout -> attacker impersonation using Host A public fields blocked -> Host A legitimate PoP relogin recovers cleanly!
  const credsBForDir = appB.multihost.store.readAccount()!;
  const dirResB = await fetch(new URL("/api/v1/devices", coord.baseUrl), {
    headers: { authorization: `Bearer ${credsBForDir.deviceToken}` },
  });
  assert.equal(dirResB.status, 200);
  const leakedHostA = ((await dirResB.json()) as { devices: { hostId: string; deviceId: string; label: string; platform: string; signPubKey: string; boxPubKey: string; pubKeyFingerprint: string }[] }).devices.find(
    (d) => d.hostId === appA.multihost.hostId,
  )!;
  assert.ok(leakedHostA);

  await appA.command({ type: "account.logout", requestId: "logout-a-e2e" });
  assert.equal(appA.multihost.isConnected, false);
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "send-logged-out-a", botId: "bot-alpha", threadId: "dm:bot-alpha", text: "blocked while logged out" }),
    /BOT_UNVERIFIED_READONLY/,
  );

  // Attacker attempts boxPubKey swap and forged proof against leaked Host A identity.
  const attackerEd = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" } });
  const attackerX = generateKeyPairSync("x25519", { publicKeyEncoding: { type: "spki", format: "der" }, privateKeyEncoding: { type: "pkcs8", format: "der" } });
  const spoofSwapRes = await fetch(new URL("/api/v1/auth/challenge", coord.baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "user@example.com",
      password: "strong-pass-123",
      purpose: "login",
      hostId: leakedHostA.hostId,
      deviceId: leakedHostA.deviceId,
      label: leakedHostA.label,
      platform: leakedHostA.platform,
      signPubKey: leakedHostA.signPubKey,
      boxPubKey: attackerX.publicKey.toString("base64"),
      pubKeyFingerprint: leakedHostA.pubKeyFingerprint,
    }),
  });
  assert.equal(spoofSwapRes.status, 403);
  assert.equal(((await spoofSwapRes.json()) as { code: string }).code, "DEVICE_KEY_MISMATCH");

  const legitimateChallengeRes = await fetch(new URL("/api/v1/auth/challenge", coord.baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "user@example.com",
      password: "strong-pass-123",
      purpose: "login",
      hostId: leakedHostA.hostId,
      deviceId: leakedHostA.deviceId,
      label: leakedHostA.label,
      platform: leakedHostA.platform,
      signPubKey: leakedHostA.signPubKey,
      boxPubKey: leakedHostA.boxPubKey,
      pubKeyFingerprint: leakedHostA.pubKeyFingerprint,
    }),
  });
  assert.equal(legitimateChallengeRes.status, 200);
  const chForForge = (await legitimateChallengeRes.json()) as { challengeId: string } & Parameters<typeof buildAuthChallengeMessage>[0];
  const forgedSig = sign(null, buildAuthChallengeMessage(chForForge), createPrivateKey({ key: attackerEd.privateKey, format: "der", type: "pkcs8" })).toString("base64");
  const forgedLoginRes = await fetch(new URL("/api/v1/auth/login", coord.baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      email: "user@example.com",
      password: "strong-pass-123",
      hostId: leakedHostA.hostId,
      deviceId: leakedHostA.deviceId,
      label: leakedHostA.label,
      platform: leakedHostA.platform,
      signPubKey: leakedHostA.signPubKey,
      boxPubKey: leakedHostA.boxPubKey,
      pubKeyFingerprint: leakedHostA.pubKeyFingerprint,
      challengeId: chForForge.challengeId,
      signature: forgedSig,
    }),
  });
  assert.equal(forgedLoginRes.status, 401);
  assert.equal(((await forgedLoginRes.json()) as { code: string }).code, "DEVICE_PROOF_INVALID");

  // Legitimate Host A recovers via account.login (full challenge-signature PoP + lease reconcile).
  await appA.command({
    type: "account.login",
    requestId: "relogin-a-e2e",
    coordinatorUrl: coord.baseUrl,
    email: "user@example.com",
    password: "strong-pass-123",
    deviceLabel: "Office Linux Recovered",
  });
  await eventually(() => appA.multihost.isConnected, "Host A recovered after PoP relogin");
  await appA.command({
    type: "message.send",
    requestId: "after-relogin-a",
    botId: "bot-alpha",
    threadId: "dm:bot-alpha",
    text: "AFTER_POP_RELOGIN_OK",
  });
  await eventually(async () => {
    const { data } = await appA.ledgerSnapshot();
    return data.messages.some(m => m.threadId === "dm:bot-alpha" && m.text.includes("AFTER_POP_RELOGIN_OK") && m.author.kind === "bot") && !data.typing["dm:bot-alpha"];
  }, "Host A bot-alpha unlocks and executes after legitimate PoP relogin");

  const expectedTotalMessages = (await appA.readThreadHistory("dm:bot-alpha", undefined, 100)).messages.length +
    ((await appA.ledgerSnapshot()).messageArchives?.["dm:bot-alpha"]?.archivedCount ?? 0);

  // 5. Right-click Migrate bot-alpha from Host A -> Host B!
  await appA.command({
    type: "bot.migrate",
    requestId: "mig-alpha-ab",
    botId: "bot-alpha",
    targetHostId: appB.multihost.hostId,
  });

  // Check post-migration state BEFORE reboot: Host B owns active bot-alpha; Host A evicted active bot-alpha & sees it remote.
  await eventually(() => {
    const snapB = eventsB.filter((e) => e.type === "snapshot").at(-1);
    return snapB?.type === "snapshot" && snapB.snapshot.bots.some((b) => b.id === "bot-alpha" && b.homeHostId === appB.multihost.hostId);
  }, "Host B owns migrated bot-alpha");

  const ledgerA = await appA.ledger();
  assert.equal(ledgerA.data.bots.some((b) => b.id === "bot-alpha"), false, "Host A active zone cleared");
  assert.deepEqual(ledgerA.data.bots.find((b) => b.id === "sup-stay")?.memberBotIds, ["bot-alpha"], "stay supervisor keeps migrated remote member");
  assert.equal(existsSync(join(appB.workspaceOf("bot-alpha"), "notes.md")), true, "workspace files moved to Host B");

  // Exclusive PNG on Host A moved out of active chat-images; shared PNG retained for sup-stay!
  assert.equal(existsSync(join(hostADir, "chat-images", actualSharedSha)), true, "shared image kept on Host A");
  assert.equal(existsSync(join(hostADir, "chat-images", actualExclSha)), false, "exclusive image evicted from active chat-images on Host A");

  // Reboot BOTH Host A and Host B!
  await appA.close();
  await appB.close();
  modelsA = createDeterministicTestModels("HOST_A_REBOOTED");
  modelsB = createDeterministicTestModels("HOST_B_REBOOTED");
  eventsA.length = 0;
  eventsB.length = 0;
  appA = await DeepBotApp.open({
    dataDir: hostADir,
    models: modelsA.models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: envA,
    multihost: { env: envA },
    emit: (e) => eventsA.push(e),
  });
  cleanupTargets.appA = appA;
  appB = await DeepBotApp.open({
    dataDir: hostBDir,
    models: modelsB.models,
    provider: "test",
    modelId: "test-model",
    tickMs: 25,
    debounceMs: 10,
    hostGuardEnv: envB,
    multihost: { env: envB },
    emit: (e) => eventsB.push(e),
  });
  cleanupTargets.appB = appB;

  const ledgerBAfter = await appB.ledger();
  const alphaAfter = ledgerBAfter.data.bots.find((b) => b.id === "bot-alpha")!;
  assert.equal(alphaAfter.ownerEpoch, 2);
  assert.equal(alphaAfter.homeHostId, appB.multihost.hostId);
  const actualTotalAfter = (await appB.readThreadHistory("dm:bot-alpha", undefined, 100)).messages.length +
    (ledgerBAfter.messageArchives?.["dm:bot-alpha"]?.archivedCount ?? 0);
  assert.equal(actualTotalAfter, expectedTotalMessages, "zero message loss and zero duplicate assistant bubbles after reboot");

  // Continue conversation on Host B & verify old memory is in prompt context!
  await appB.command({
    type: "message.send",
    requestId: "b-cont-after-mig",
    botId: "bot-alpha",
    threadId: "dm:bot-alpha",
    text: "CONTINUE_ON_B",
  });
  await eventually(async () => {
    return (await appB.ledgerSnapshot()).data.messages.some(m => m.threadId === "dm:bot-alpha" && m.text.includes("[HOST_B_REBOOTED|MEM_HIT]"));
  }, "continuation on B sees old memory");

  // Host A sidebar sees remote bot-alpha online; shutting down B flips A's view to remote_offline & blocks writes!
  await eventually(() => {
    const snapA = eventsA.filter((e) => e.type === "snapshot").at(-1);
    return snapA?.type === "snapshot" && snapA.snapshot.bots.some((b) => b.id === "bot-alpha" && b.ownershipStatus === "remote_online");
  }, "Host A sees migrated bot-alpha online");

  await appB.close();
  await eventually(() => {
    const snapA = eventsA.filter((e) => e.type === "snapshot").at(-1);
    return snapA?.type === "snapshot" && snapA.snapshot.bots.some((b) => b.id === "bot-alpha" && b.ownershipStatus === "remote_offline");
  }, "Host A sees offline remote view when Host B stops");
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "send-while-b-off", botId: "bot-alpha", threadId: "dm:bot-alpha", text: "should fail" }),
    /离线/,
  );
});

test("Failure & Recovery Matrix (4A-4E, R1-R6, old-backup boundaries, and offline local-only boundary)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-e2e-matrix-"));
  const coordDir = join(root, "coord");
  const hostADir = join(root, "host-a");
  const hostBDir = join(root, "host-b");
  const guardADir = join(root, "guard-a");
  const guardBDir = join(root, "guard-b");
  const backupsDir = join(root, "backups");
  mkdirSync(coordDir, { recursive: true });
  mkdirSync(hostADir, { recursive: true });
  mkdirSync(hostBDir, { recursive: true });
  mkdirSync(backupsDir, { recursive: true });

  const matrixCleanup: { coord?: CoordinatorServer; appA?: DeepBotApp; appB?: DeepBotApp } = {};
  t.after(async () => {
    await matrixCleanup.appA?.close().catch(() => {});
    await matrixCleanup.appB?.close().catch(() => {});
    await matrixCleanup.coord?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  let coord = new CoordinatorServer({ dbPath: join(coordDir, "coord.sqlite"), singleAccount: true });
  matrixCleanup.coord = coord;
  await coord.start();
  const coordPort = coord.port;
  coord.auth.provisionAccount("matrix@example.com", "matrix-pass-1");

  const envA = { DEEPBOT_HOST_GUARD_DIR: guardADir };
  const envB = { DEEPBOT_HOST_GUARD_DIR: guardBDir };
  let dropAck = false;
  let corruptBundle = false;
  let crashCoordOnBundle = false;

  const openA = async (hangForeground = false) => {
    const app = await DeepBotApp.open({
      dataDir: hostADir,
      models: createDeterministicTestModels("A", { hangForeground }).models,
      provider: "test",
      modelId: "test-model",
      tickMs: 25,
      debounceMs: 10,
      hostGuardEnv: envA,
      multihost: {
        env: envA,
        bootVerifyTimeoutMs: 700,
        onCorruptOutgoingMigrationBundle: (buf) => {
          if (crashCoordOnBundle) {
            crashCoordOnBundle = false;
            void coord.close();
            return buf;
          }
          if (!corruptBundle) return buf;
          corruptBundle = false;
          const bad = Buffer.from(buf);
          bad[bad.length - 5] = (bad[bad.length - 5] ?? 0) ^ 0x5a;
          return bad;
        },
      },
    });
    matrixCleanup.appA = app;
    return app;
  };
  const openB = async () => {
    const app = await DeepBotApp.open({
      dataDir: hostBDir,
      models: createDeterministicTestModels("B").models,
      provider: "test",
      modelId: "test-model",
      tickMs: 25,
      debounceMs: 10,
      hostGuardEnv: envB,
      multihost: {
        env: envB,
        bootVerifyTimeoutMs: 700,
        beforeTargetCommitForMigration: () => {
          if (!dropAck) return;
          dropAck = false;
          matrixCleanup.appA?.multihost.disconnectRelayForTest();
        },
        dropCommitAckForMigration: () => false,
      },
    });
    matrixCleanup.appB = app;
    return app;
  };

  let appA = await openA();
  let appB = await openB();

  // Snap 1: pre-login `<dataDir>` with local-only `xiaocai`.
  await appA.close();
  cpSync(hostADir, join(backupsDir, "snap-pre-login"), { recursive: true });
  appA = await openA();

  // Offline local-only Bot can execute & rejects bot.migrate with NOT_MIGRATABLE.
  await appA.command({ type: "message.send", requestId: "local-ok", botId: "xiaocai", threadId: "dm:xiaocai", text: "offline local ok" });
  await appA.command({ type: "account.login", requestId: "m-login-a", coordinatorUrl: coord.baseUrl, email: "matrix@example.com", password: "matrix-pass-1" });
  await appB.command({ type: "account.login", requestId: "m-login-b", coordinatorUrl: coord.baseUrl, email: "matrix@example.com", password: "matrix-pass-1" });
  await eventually(() => appA.multihost.isConnected && appB.multihost.isConnected, "connected to coordinator");

  // Wait for xiaocai to settle.
  await eventually(async () => (await appA.countBotInFlight("xiaocai")) === 0, "xiaocai idle");

  // Legacy xiaocai (`migratable: false`) rejects `bot.upsert({ migratable: true })` and rejects `bot.migrate` (`NOT_MIGRATABLE`).
  await assert.rejects(
    appA.command({ type: "bot.upsert", requestId: "bad-flip", bot: { id: "xiaocai", name: "小菜", migratable: true } }),
    /升级为可迁移/,
  );
  await assert.rejects(
    appA.command({ type: "bot.migrate", requestId: "not-mig-fail", botId: "xiaocai", targetHostId: appB.multihost.hostId }),
    /NOT_MIGRATABLE/,
  );

  // Snap 2: logged in, pre-promote `xiaocai` `<dataDir>`.
  await appA.close();
  cpSync(hostADir, join(backupsDir, "snap-pre-promote"), { recursive: true });
  appA = await openA();
  await eventually(() => appA.multihost.isConnected, "A reconnected");

  // Promote xiaocai -> creates brand new global ID.
  await appA.command({ type: "bot.promote", requestId: "promote-xc", botId: "xiaocai" });
  const promotedId = (await appA.ledger()).data.bots.find((b) => b.migratable === true)!.id;

  // Also create born-migratable `bot-born` & take Snap 4 (full disk snapshot including guard!).
  await appA.command({ type: "bot.upsert", requestId: "born-1", bot: { id: "bot-born", name: "Born" } });
  await appA.close();
  cpSync(hostADir, join(backupsDir, "snap-prefreeze-a"), { recursive: true });
  cpSync(guardADir, join(backupsDir, "snap-full-guard-a"), { recursive: true });
  appA = await openA();
  await eventually(() => appA.multihost.isConnected && appB.multihost.isConnected, "connected after snap");

  // Exp 4C/4D/4E + Force Takeover Forbidden directly on Coordinator.
  const credsB = appB.multihost.store.readAccount()!;
  const forceRes = await fetch(new URL("/api/v1/migrations/force-takeover", coord.baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${credsB.deviceToken}` },
    body: JSON.stringify({ botId: promotedId }),
  });
  assert.equal(forceRes.status, 409);
  assert.equal(((await forceRes.json()) as { code: string }).code, "OFFLINE_FORCE_TAKEOVER_FORBIDDEN");

  const freezeInFlightRes = await fetch(new URL("/api/v1/migrations/freeze", coord.baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${credsB.deviceToken}` },
    body: JSON.stringify({
      migrationId: "bad-freeze",
      botId: promotedId,
      fromHostId: appA.multihost.hostId,
      toHostId: appB.multihost.hostId,
      expectedEpoch: 1,
      inFlightCount: 2,
    }),
  });
  assert.equal(freezeInFlightRes.status, 400);

  // Exp 4A-corrupt: corrupted bundle triggers atomic ABORTED -> source unfreezes safely.
  corruptBundle = true;
  await assert.rejects(
    appA.command({ type: "bot.migrate", requestId: "mig-corrupt", botId: "bot-born", targetHostId: appB.multihost.hostId }),
  );
  await appA.command({ type: "message.send", requestId: "after-corrupt-abort", botId: "bot-born", threadId: "dm:bot-born", text: "works again" });
  await eventually(async () => (await appA.countBotInFlight("bot-born")) === 0, "settled after corrupt abort");

  // Exp 4A-ack-loss: CAS committed + ACK dropped -> CUTOVER_UNKNOWN stays persistently frozen across reboot; cancel sees ALREADY_COMMITTED & evicts.
  dropAck = true;
  await assert.rejects(
    appA.command({ type: "bot.migrate", requestId: "mig-drop-ack", botId: "bot-born", targetHostId: appB.multihost.hostId }),
  );
  // Source MUST stay frozen (`BOT_FROZEN_MIGRATING`), while B completes CAS and activates!
  await eventually(async () => (await appB.ledger()).data.bots.some((b) => b.id === "bot-born"), "B activated cleanly after CAS");
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "blocked-unknown-1", botId: "bot-born", threadId: "dm:bot-born", text: "must block" }),
    /BOT_FROZEN_MIGRATING/,
  );

  // Disconnect network and reboot A offline -> STILL persistently frozen!
  const migIdUnknown = appA.multihost.store.listMigrationJobs().find((j) => j.state === "CUTOVER_UNKNOWN")!.migrationId;
  await appA.close();
  await coord.close();
  appA = await openA();
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "blocked-unknown-offline-reboot", botId: "bot-born", threadId: "dm:bot-born", text: "must stay frozen offline" }),
    /BOT_FROZEN_MIGRATING|BOT_UNVERIFIED_READONLY/,
  );
  await appA.close();

  // Restart Coordinator & A -> verify reconciles `ALREADY_COMMITTED` and evicts `bot-born` on A without double execution!
  coord = new CoordinatorServer({ dbPath: join(coordDir, "coord.sqlite"), host: "127.0.0.1", port: coordPort, singleAccount: true });
  matrixCleanup.coord = coord;
  await coord.start();
  appA = await openA();
  await eventually(async () => !(await appA.ledger()).data.bots.some((b) => b.id === "bot-born"), "A evicted fenced copy on reconcile");
  void migIdUnknown;

  // Exp 4B-coordinator-down-post-freeze: freeze succeeds, then coordinator dies -> CUTOVER_UNKNOWN stays frozen across crash+reboot until atomic ABORTED!
  await appB.close();
  appB = await openB();
  await eventually(() => appA.multihost.isConnected && appB.multihost.isConnected, "reconnected before crash test");
  crashCoordOnBundle = true;
  await assert.rejects(
    appA.command({ type: "bot.migrate", requestId: "mig-coord-down", botId: promotedId, targetHostId: appB.multihost.hostId }),
  );
  const stuckMigId = appA.multihost.store.listMigrationJobs().find((j) => j.botId === promotedId && j.state === "CUTOVER_UNKNOWN")!.migrationId;

  // Restart A offline -> stays frozen!
  await appA.close();
  appA = await openA();
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "stuck-offline", botId: promotedId, threadId: `dm:${promotedId}`, text: "still frozen" }),
    /BOT_FROZEN_MIGRATING|BOT_UNVERIFIED_READONLY/,
  );

  // Restart Coordinator -> cancel migration receives atomic ABORTED -> unfreezes A & blocks late commit!
  coord = new CoordinatorServer({ dbPath: join(coordDir, "coord.sqlite"), host: "127.0.0.1", port: coordPort, singleAccount: true });
  matrixCleanup.coord = coord;
  await coord.start();
  await appA.command({ type: "bot.reverify", requestId: "reverify-before-cancel", botId: promotedId }).catch(() => {});
  await eventually(() => appA.multihost.isConnected, "A connected to restarted coord");
  await appA.command({ type: "bot.migrate.cancel", requestId: "cancel-stuck-mig", migrationId: stuckMigId });
  await appA.command({ type: "message.send", requestId: "unfrozen-after-abort", botId: promotedId, threadId: `dm:${promotedId}`, text: "unfrozen safely" });
  await eventually(async () => (await appA.countBotInFlight(promotedId)) === 0, "settled after unfreeze");

  // Migrate promotedId cleanly to B so old snapshots on A would cause split-brain if not blocked!
  await eventually(() => appB.multihost.isConnected, "B connected");
  await appA.command({ type: "bot.migrate", requestId: "mig-promoted-clean", botId: promotedId, targetHostId: appB.multihost.hostId });
  assert.equal((await appB.ledger()).data.bots.some((b) => b.id === promotedId), true);

  // Old-backup boundary tests while Coordinator is OFFLINE!
  await coord.close();

  // Rollback 1: `<dataDir>` restored to PRE-LOGIN snapshot while external `guardADir` stays current -> CANNOT run offline!
  await appA.close();
  rmSync(hostADir, { recursive: true, force: true });
  cpSync(join(backupsDir, "snap-pre-login"), hostADir, { recursive: true });
  appA = await openA();
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "rb-pre-login", botId: "xiaocai", threadId: "dm:xiaocai", text: "blocked pre-login rollback" }),
    /BOT_UNVERIFIED_READONLY|BOT_FENCED_OUT/,
  );

  // Rollback 2: `<dataDir>` restored to PRE-PROMOTE snapshot -> CANNOT run offline (`PROMOTED_SUPERSEDED`)!
  await appA.close();
  rmSync(hostADir, { recursive: true, force: true });
  cpSync(join(backupsDir, "snap-pre-promote"), hostADir, { recursive: true });
  appA = await openA();
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "rb-pre-promote", botId: "xiaocai", threadId: "dm:xiaocai", text: "blocked pre-promote rollback" }),
    /BOT_FENCED_OUT/,
  );

  // Rollback 3: `<dataDir>` restored to PRE-FREEZE snapshot + tampered `migratable: false` -> external guard blocks offline!
  await appA.close();
  rmSync(hostADir, { recursive: true, force: true });
  cpSync(join(backupsDir, "snap-prefreeze-a"), hostADir, { recursive: true });
  appA = await openA();
  await appA.mutate((l) => {
    const born = l.data.bots.find((b) => b.id === "bot-born");
    if (born) born.migratable = false;
  });
  await appA.close();
  appA = await openA();
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "rb-tampered-offline", botId: "bot-born", threadId: "dm:bot-born", text: "blocked tampered" }),
    /BOT_UNVERIFIED_READONLY|BOT_FROZEN_MIGRATING|BOT_FENCED_OUT/,
  );

  // Rollback 4: FULL-DISK snapshot (both dataDir + guardDir) of born-migratable Bot -> locked offline, fenced on reconnect!
  await appA.close();
  rmSync(hostADir, { recursive: true, force: true });
  rmSync(guardADir, { recursive: true, force: true });
  cpSync(join(backupsDir, "snap-prefreeze-a"), hostADir, { recursive: true });
  cpSync(join(backupsDir, "snap-full-guard-a"), guardADir, { recursive: true });
  appA = await openA();
  await assert.rejects(
    appA.command({ type: "message.send", requestId: "rb-full-disk-offline", botId: "bot-born", threadId: "dm:bot-born", text: "blocked full disk" }),
    /BOT_UNVERIFIED_READONLY/,
  );

  coord = new CoordinatorServer({ dbPath: join(coordDir, "coord.sqlite"), host: "127.0.0.1", port: coordPort, singleAccount: true });
  matrixCleanup.coord = coord;
  await coord.start();
  await appA.command({ type: "bot.reverify", requestId: "reverify-after-coord-restart", botId: "bot-born" }).catch(() => {});
  await eventually(() => appA.multihost.isConnected, "A reconnected to restarted coord");
  await eventually(async () => !(await appA.ledger()).data.bots.some((b) => b.id === "bot-born"), "A fenced and evicted full-disk rolled back born-migratable bot on reconnect");

  // Target activation invariant check: inFlightCount != 0 rejected cleanly.
  await assert.rejects(
    appB.activateStagedBot({
      migrationId: "bad-act",
      bundle: {} as never,
      stagedDir: hostBDir,
      freezeReceipt: { migrationId: "bad-act", botId: "x", fromHostId: "a", toHostId: "b", expectedEpoch: 1, inFlightCount: 0, frozenAt: Date.now() },
      cutoverReceipt: { migrationId: "wrong", botId: "x", fromHostId: "a", homeHostId: "b", ownerEpoch: 2, committedAt: Date.now() },
      localHostId: appB.multihost.hostId,
    }),
    /切换证明/,
  );
});
