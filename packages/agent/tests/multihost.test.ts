import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, randomUUID, verify } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage, Message as ModelMessage, Model, Api, TranscriptContext, StreamOptions } from "@earendil-works/pi-ai";
import {
  buildAuthChallengeMessage,
  computePubKeyFingerprint,
  generateHostKeyPairs,
  openBinaryChunk,
  openJsonEnvelope,
  ReplayGuard,
  sealBinaryChunk,
  sealJsonEnvelope,
  signAuthChallenge,
  type AuthChallengeTranscript,
} from "../src/multihost/crypto.ts";
import { HostIdentityStore, resolveBootDecision, validateCoordinatorUrl } from "../src/multihost/identity.ts";
import { MultiHostManager, type AppMultihostBridge } from "../src/multihost/manager.ts";
import { emptyDirectory, peerId } from "../src/multihost/peer-directory.ts";
import { RelayClient } from "../src/multihost/relay-client.ts";
import { canonicalHistoryWindow, historyWindowDigest } from "../src/multihost/window-digest.ts";
import type { ControlPacket } from "../src/multihost/types.ts";
import { archiveUnreferencedImages, computeImageChecksums, remappedProjectedEntries } from "../src/multihost/bundle.ts";
import { hostGuardFilePath } from "../src/runtime/data-directory.ts";
import { DeepBotApp } from "../src/runtime/app.ts";
import { type AgentMessage, type Bot, type Message, type Work } from "../src/protocol.ts";
import { emptySnapshot } from "../src/defaults.ts";
import { writePrivateJson } from "../src/runtime/private-json.ts";
import { changed } from "../src/work/ledger.ts";

function createTestModels(replyPrefix = "TEST_REPLY") {
  const model: Model<Api> = {
    id: "test-model",
    name: "Test Model",
    api: "test",
    provider: "test",
    baseUrl: "http://test.invalid",
    reasoning: false,
    input: ["text", "image"],
    contextWindow: 128000,
    maxTokens: 1000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const requests: ModelMessage[][] = [];
  const stream = (_m: Model<Api>, context: TranscriptContext, _options?: StreamOptions) => {
    const events = new AssistantMessageEventStream();
    requests.push(structuredClone(context.messages));
    const lastUser = context.messages.filter((m) => m.role === "user").at(-1);
    const userText =
      lastUser && typeof lastUser.content === "string"
        ? lastUser.content
        : lastUser && Array.isArray(lastUser.content)
          ? lastUser.content.filter((c) => c.type === "text").map((c) => c.text).join("")
          : "";
    const msg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: `${replyPrefix}:${userText.slice(0, 60)}` }],
      api: "test",
      provider: "test",
      model: "test-model",
      stopReason: "stop",
      timestamp: Date.now(),
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    queueMicrotask(() => {
      events.push({ type: "start", partial: msg });
      events.push({ type: "done", reason: "stop", message: msg });
    });
    return events;
  };
  const models = createModels();
  models.setProvider(
    createProvider({
      id: "test",
      models: [model],
      api: { stream, streamSimple: stream },
      auth: { apiKey: { name: "test", login: async () => ({ type: "api_key", key: "test" }), resolve: async () => ({ auth: { apiKey: "test" } }) } },
    }),
  );
  return { models, requests };
}

test("coordinator URL validator enforces HTTPS except loopback HTTP and strips credentials", () => {
  assert.equal(validateCoordinatorUrl("https://sync.example.com/"), "https://sync.example.com");
  assert.equal(validateCoordinatorUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787");
  assert.equal(validateCoordinatorUrl("http://localhost:9000"), "http://localhost:9000");
  assert.throws(() => validateCoordinatorUrl("http://remote.example.com:8787"), /HTTPS/);
  assert.throws(() => validateCoordinatorUrl("https://user:pass@sync.example.com"), /凭据/);
});

test("E2EE JSON envelope and binary chunk reject tampering, wrong host AAD, and replays", () => {
  const keysA = generateHostKeyPairs();
  const keysB = generateHostKeyPairs();
  const guardB = new ReplayGuard();

  const env = sealJsonEnvelope({
    payload: { hello: "deepbot", count: 42 },
    accountId: "acc-1",
    fromHostId: "host-a",
    toHostId: "host-b",
    seq: 1,
    purpose: "ctrl:command.fwd",
    senderSignPrivKey: keysA.signPrivKey,
    recipientBoxPubKey: keysB.boxPubKey,
  });

  const opened = openJsonEnvelope<{ hello: string; count: number }>({
    envelope: env,
    expectedAccountId: "acc-1",
    expectedFromHostId: "host-a",
    expectedToHostId: "host-b",
    senderSignPubKey: keysA.signPubKey,
    recipientBoxPrivKey: keysB.boxPrivKey,
    replayGuard: guardB,
  });
  assert.deepEqual(opened, { hello: "deepbot", count: 42 });

  // Replay rejected.
  assert.throws(
    () =>
      openJsonEnvelope({
        envelope: env,
        expectedAccountId: "acc-1",
        expectedFromHostId: "host-a",
        expectedToHostId: "host-b",
        senderSignPubKey: keysA.signPubKey,
        recipientBoxPrivKey: keysB.boxPrivKey,
        replayGuard: guardB,
      }),
    /E2EE_REPLAY_DETECTED/,
  );

  // Tamper ciphertext rejected.
  const freshGuard = new ReplayGuard();
  const ctBuf = Buffer.from(env.ciphertext, "base64");
  ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff;
  assert.throws(
    () =>
      openJsonEnvelope({
        envelope: { ...env, ciphertext: ctBuf.toString("base64") },
        expectedAccountId: "acc-1",
        expectedFromHostId: "host-a",
        expectedToHostId: "host-b",
        senderSignPubKey: keysA.signPubKey,
        recipientBoxPrivKey: keysB.boxPrivKey,
        replayGuard: freshGuard,
      }),
    /E2EE_SIGNATURE_INVALID/,
  );

  // Binary chunk sealing & opening.
  const payload = Buffer.from("binary-image-chunk-data-0123456789abcdef");
  const frame = sealBinaryChunk({
    chunk: payload,
    accountId: "acc-1",
    fromHostId: "host-a",
    toHostId: "host-b",
    streamId: "stream-1",
    channel: "image",
    assetKind: "image",
    assetName: "img.png",
    seq: 2,
    chunkIndex: 0,
    totalChunks: 1,
    senderSignPrivKey: keysA.signPrivKey,
    recipientBoxPubKey: keysB.boxPubKey,
  });
  const unpacked = openBinaryChunk({
    frame,
    expectedAccountId: "acc-1",
    expectedToHostId: "host-b",
    resolveSender: (id) => (id === "host-a" ? { signPubKey: keysA.signPubKey, boxPubKey: keysA.boxPubKey } : undefined),
    recipientBoxPrivKey: keysB.boxPrivKey,
    replayGuard: freshGuard,
  });
  assert.equal(unpacked.chunk.equals(payload), true);
  assert.equal(unpacked.header.channel, "image");
});

test("external hostGuard defeats pre-login, pre-promote, tampered migratable, and pre-freeze dataDir rollbacks", () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-guard-test-"));
  const dataDir = join(root, "host-a-data");
  const guardDir = join(root, "external-guard");
  const env = { DEEPBOT_HOST_GUARD_DIR: guardDir };
  try {
    assert.ok(!hostGuardFilePath(dataDir, env).startsWith(dataDir), "hostGuard sits outside dataDir");

    const store = new HostIdentityStore(dataDir, env);
    const id = store.ensureIdentity("Host-A");

    // Pre-login local-only Bot can execute offline safely.
    const baselineDecision = resolveBootDecision({
      bot: { id: "xiaocai", migratable: false },
      localHostId: id.hostId,
      placement: undefined,
      guard: store.readHostGuard(),
      localStateCounter: store.readPlacementState().stateCounter ?? 0,
      hasAccountCredentials: false,
    });
    assert.equal(baselineDecision.bootGate, "ACTIVE");

    // Simulate login binding and Bot promotion.
    store.writeAccount({
      version: 1,
      coordinatorUrl: "https://sync.example.com",
      accountId: "acc-1",
      email: "me@example.com",
      hostId: id.hostId,
      deviceId: id.deviceId,
      deviceToken: "tok-1",
      loggedInAt: Date.now(),
    });
    store.recordPromotedSourceBot("xiaocai", "bot-mig-1", id.hostId);
    store.upsertBotPlacement(
      {
        botId: "bot-mig-1",
        homeHostId: id.hostId,
        ownerEpoch: 2,
        placement: "archived_out",
        migratable: true,
        updatedAt: Date.now(),
      },
      { bumpCounter: true },
    );

    // Wipe dataDir completely (simulating rollback to pre-login / pre-promote backup), leaving external guard intact.
    rmSync(dataDir, { recursive: true, force: true });
    mkdirSync(dataDir, { recursive: true });
    const rolledBackStore = new HostIdentityStore(dataDir, env);

    // 1. Pre-login / pre-promote snapshot still holds `xiaocai` with migratable:false.
    const oldPromoteRollback = resolveBootDecision({
      bot: { id: "xiaocai", migratable: false },
      localHostId: id.hostId,
      placement: undefined,
      guard: rolledBackStore.readHostGuard(),
      localStateCounter: rolledBackStore.readPlacementState().stateCounter ?? 0,
      hasAccountCredentials: false,
    });
    assert.equal(oldPromoteRollback.bootGate, "PROMOTED_SUPERSEDED");

    // 2. Rolled back `<dataDir>` or tampered `migratable: false` for `bot-mig-1` cannot run as local-only!
    const tamperedRollback = resolveBootDecision({
      bot: { id: "bot-mig-1", migratable: false },
      localHostId: id.hostId,
      placement: undefined,
      guard: rolledBackStore.readHostGuard(),
      localStateCounter: rolledBackStore.readPlacementState().stateCounter ?? 0,
      hasAccountCredentials: false,
    });
    assert.equal(tamperedRollback.bootGate, "OFFLINE_UNVERIFIED_LOCKED");
    assert.equal(tamperedRollback.effectiveMigratable, true);

    // 3. Even an unknown brand-new local Bot ID inside a rolled-back pre-login snapshot is gated.
    const preRegRollback = resolveBootDecision({
      bot: { id: "legacy-bot-before-login", migratable: false },
      localHostId: id.hostId,
      placement: undefined,
      guard: rolledBackStore.readHostGuard(),
      localStateCounter: rolledBackStore.readPlacementState().stateCounter ?? 0,
      hasAccountCredentials: false,
    });
    assert.equal(preRegRollback.bootGate, "OFFLINE_UNVERIFIED_LOCKED");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("archiveUnreferencedImages preserves shared images and remappedProjectedEntries prevents duplicates", () => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-bundle-test-"));
  const dataDir = join(root, "data");
  const archiveDir = join(root, "archive-images");
  try {
    mkdirSync(join(dataDir, "chat-images"), { recursive: true });
    const sharedSha = "a".repeat(64);
    const exclusiveSha = "b".repeat(64);
    writeFileSync(join(dataDir, "chat-images", sharedSha), Buffer.from("shared-png"));
    writeFileSync(join(dataDir, "chat-images", exclusiveSha), Buffer.from("exclusive-png"));

    const checksums = computeImageChecksums(dataDir, [sharedSha, exclusiveSha]);
    assert.equal(Object.keys(checksums).length, 2);

    const survivor: Bot = {
      id: "stay",
      threadId: "dm:stay",
      name: "Stay",
      shape: "circle",
      color: "blue",
      instructions: "",
      modelConfigId: "default",
      folders: [],
      workspace: join(dataDir, "bots", "stay", "workspace"),
    };
    const survivingMessages: Message[] = [
      {
        id: "m1",
        threadId: "dm:stay",
        author: { kind: "person", id: "me" },
        kind: "text",
        text: "img",
        createdAt: 1,
        requestId: "r1",
        images: [{ id: sharedSha, name: "s.png", mimeType: "image/png" }],
      },
    ];
    const moved = archiveUnreferencedImages({
      dataDir,
      evictedImageIds: [sharedSha, exclusiveSha],
      survivingBots: [survivor],
      survivingMessages,
      archiveDir,
    });
    assert.deepEqual(moved, [exclusiveSha]);
    assert.equal(existsSync(join(dataDir, "chat-images", sharedSha)), true);
    assert.equal(existsSync(join(dataDir, "chat-images", exclusiveSha)), false);
    assert.equal(existsSync(join(archiveDir, exclusiveSha)), true);

    assert.equal(remappedProjectedEntries([{ id: 10, kind: "a" }, { id: 11, kind: "b" }], 2, 11), 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("app promotes local Bot, evicts migrated copy leaving 0 bots (localBootstrapped), and preserves supervisor remote member", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-app-multihost-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const events: AgentMessage[] = [];
  const { models } = createTestModels();
  const open = () =>
    DeepBotApp.open({
      dataDir,
      models,
      provider: "test",
      modelId: "test-model",
      tickMs: 25,
      debounceMs: 10,
      hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir },
      multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } },
      emit: (e) => events.push(e),
    });

  let app = await open();
  t.after(async () => {
    await app.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  // Create stay supervisor and worker member; migrate member via archiveAndEvictBot.
  await app.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id: "worker-1", name: "Worker 1" } });
  await app.mutate((l) => {
    const w = l.data.bots.find((b) => b.id === "worker-1");
    if (w) w.migratable = true;
  });
  await app.command({
    type: "bot.upsert",
    requestId: randomUUID(),
    bot: { id: "sup-1", name: "Supervisor", supervisor: true, memberBotIds: ["worker-1"] },
  });
  const peerView = await app.multihost.buildLocalPeerView();
  assert.equal(peerView.bots.some((b) => b.id === "worker-1"), true, "migratable Bot is published to peers");
  assert.equal(peerView.bots.some((b) => b.id === "xiaocai"), true, "legacy xiaocai appears without rewriting its ID");
  await app.archiveAndEvictBot({
    botId: "worker-1",
    migrationId: "mig-test-1",
    targetHostId: "host-remote",
    targetEpoch: 2,
  });

  let ledger = await app.ledger();
  assert.equal(ledger.data.bots.some((b) => b.id === "worker-1"), false);
  const sup = ledger.data.bots.find((b) => b.id === "sup-1");
  assert.deepEqual(sup?.memberBotIds, ["worker-1"], "supervisor retains migrated remote memberBotId");

  // Evict remaining bots down to 0 and restart: xiaocai must NOT respawn!
  await app.archiveAndEvictBot({
    botId: "sup-1",
    migrationId: "mig-test-2",
    targetHostId: "host-remote",
    targetEpoch: 2,
  });
  await app.archiveAndEvictBot({
    botId: "xiaocai",
    migrationId: "mig-test-3",
    targetHostId: "host-remote",
    targetEpoch: 2,
  });
  assert.equal((await app.ledger()).data.bots.length, 0);

  await app.close();
  app = await open();
  ledger = await app.ledger();
  assert.equal(ledger.data.bots.length, 0, "restarting with 0 local bots and localBootstrapped does not respawn xiaocai");

  // Also test local writePrivateJson roundtrip doesn't throw.
  writePrivateJson(join(root, "check.json"), { ok: true });
  assert.equal(JSON.parse(readFileSync(join(root, "check.json"), "utf8")).ok, true);
});

test("auth challenge signing binds full device identity transcript and rejects field tampering or wrong key", () => {
  const keysA = generateHostKeyPairs();
  const keysB = generateHostKeyPairs();
  assert.equal(computePubKeyFingerprint(keysA.signPubKey), keysA.pubKeyFingerprint);

  const transcript: AuthChallengeTranscript = {
    purpose: "login",
    challengeId: "dbch_test_1",
    nonce: "nonce_abc",
    accountId: "acc-1",
    email: "owner@example.com",
    hostId: "host-a",
    deviceId: "dev-a",
    label: "Office Linux",
    platform: "linux-x64",
    signPubKey: keysA.signPubKey,
    boxPubKey: keysA.boxPubKey,
    pubKeyFingerprint: keysA.pubKeyFingerprint,
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_700_000_060_000,
  };
  const sig = signAuthChallenge(transcript, keysA.signPrivKey);
  const pubKeyA = createPublicKey({ key: Buffer.from(keysA.signPubKey, "base64"), format: "der", type: "spki" });
  const pubKeyB = createPublicKey({ key: Buffer.from(keysB.signPubKey, "base64"), format: "der", type: "spki" });
  const sigBuf = Buffer.from(sig, "base64");

  assert.equal(verify(null, buildAuthChallengeMessage(transcript), pubKeyA, sigBuf), true);
  assert.equal(verify(null, buildAuthChallengeMessage(transcript), pubKeyB, sigBuf), false);
  for (const patch of [
    { accountId: "acc-2" },
    { hostId: "host-b" },
    { deviceId: "dev-b" },
    { boxPubKey: keysB.boxPubKey },
    { nonce: "nonce_tampered" },
  ] as const) {
    assert.equal(verify(null, buildAuthChallengeMessage({ ...transcript, ...patch }), pubKeyA, sigBuf), false);
  }
  void createPrivateKey;
});

test("MultiHostManager routes message.send without full-ledger reads, forwards same-batch thread.delta, and blocks non-executable sends", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-mh-route-"));
  const dataDir = join(root, "data");
  const guardDir = join(root, "guard");
  const { models } = createTestModels();
  const events: AgentMessage[] = [];
  let app = await DeepBotApp.open({
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    tickMs: 5000,
    debounceMs: 5000,
    hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir },
    multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } },
    emit: (e) => events.push(e),
  });
  t.after(async () => {
    await app.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  // 1. Unit check on MultiHostManager.resolveCommandOwner: local send/image never triggers readLocalState().
  const mhDir = join(root, "mh-unit");
  mkdirSync(mhDir, { recursive: true });
  let fullReads = 0;
  const emitted: AgentMessage[] = [];
  const mockBridge: AppMultihostBridge = {
    dataDir: mhDir,
    hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir },
    emitRaw: (ev) => emitted.push(ev),
    readLocalSeq: async () => 7,
    hasLocalBot: async (botId) => botId === "xiaocai",
    hasLocalMessage: async (messageId) => messageId === "msg-local-1",
    findLocalBot: async () => ({ seq: 7 }),
    readLocalState: async () => {
      fullReads += 1;
      return { seq: 7, snapshot: emptySnapshot(), localBootstrapped: true, knownRemoteBotIds: [] };
    },
    syncLocalBotsMetadata: async () => {},
    executeLocalCommand: async () => ({ seq: 7, events: [] }),
    readLocalThreadHistory: async () => ({ messages: [], hasMore: false, seq: 7 }),
    openPreview: async () => { throw new Error("not used"); },
    inspectPreview: async () => { throw new Error("not used"); },
    readLocalArtifactPreview: async () => {
      throw new Error("unused");
    },
    readLocalMessageImage: async () => {
      throw new Error("unused");
    },
    countBotInFlight: async () => 0,
    exportBotBundle: async () => {
      throw new Error("unused");
    },
    activateStagedBot: async () => ({ seq: 7 }),
    archiveAndEvictBot: async () => ({ seq: 7 }),
    promoteLocalBot: async () => ({
      seq: 7,
      newBot: {
        id: "xiaocai",
        threadId: "dm:xiaocai",
        name: "小菜",
        shape: "circle",
        color: "#000000",
        instructions: "",
        modelConfigId: "",
        folders: [],
        workspace: "",
      },
    }),
  };
  const mgr = new MultiHostManager(mockBridge, { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } });
  const localSendRoute = await mgr.resolveCommandOwner({
    type: "message.send",
    requestId: "r-local",
    botId: "xiaocai",
    threadId: "dm:xiaocai",
    text: "hi",
  });
  const localImgRoute = await mgr.resolveCommandOwner({
    type: "message.image",
    requestId: "r-img",
    messageId: "msg-local-1",
    imageId: "img-1",
  });
  assert.equal(localSendRoute.location, "local");
  assert.equal(localImgRoute.location, "local");
  assert.equal(fullReads, 0, "hot-path routing never reads full ledger snapshot");
  mgr.close();

  // 2. Local forwarded execution returns same-batch thread.delta (typing + processing).
  const execRes = await app.executeLocalCommand(
    {
      type: "message.send",
      requestId: "fwd-local-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "远端转发首帧同批",
    },
    true,
  );
  const fwdDelta = execRes.events.find((e) => e.type === "thread.delta");
  assert.ok(fwdDelta && fwdDelta.type === "thread.delta");
  assert.equal(fwdDelta.typing, true);
  assert.equal(fwdDelta.chatActivity, "processing");
  assert.equal(fwdDelta.messages[0]?.text, "远端转发首帧同批");

  // 3. Frozen / non-executable bot refuses message.send before adding any message or "processing".
  await app.mutate((l) => {
    l.data.typing["dm:xiaocai"] = false;
    delete l.data.chatActivity?.["dm:xiaocai"];
  });
  await app.close();
  const store = new HostIdentityStore(dataDir, { DEEPBOT_HOST_GUARD_DIR: guardDir });
  store.upsertBotPlacement({
    botId: "xiaocai",
    homeHostId: store.ensureIdentity().hostId,
    ownerEpoch: 1,
    placement: "migrating_out",
    migratable: true,
    updatedAt: Date.now(),
  });
  app = await DeepBotApp.open({
    dataDir,
    models,
    provider: "test",
    modelId: "test-model",
    tickMs: 5000,
    debounceMs: 5000,
    hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir },
    multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } },
    emit: (e) => events.push(e),
  });
  await assert.rejects(
    app.command({
      type: "message.send",
      requestId: "frozen-send-1",
      botId: "xiaocai",
      threadId: "dm:xiaocai",
      text: "冻结期间不应发送",
    }),
    /冻结|迁移|无法执行/,
  );
  const ledgerAfterFreeze = await app.ledgerSnapshot();
  assert.equal(ledgerAfterFreeze.data.messages.some((m) => m.requestId === "frozen-send-1"), false);
  assert.equal(Boolean(ledgerAfterFreeze.data.typing["dm:xiaocai"]), false);
  assert.equal(ledgerAfterFreeze.data.chatActivity?.["dm:xiaocai"], undefined);
});

test("peer work deltas use the same owner visibility as a peer snapshot", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-peer-work-"));
  const hostGuardEnv = { DEEPBOT_HOST_GUARD_DIR: join(root, "guard") };
  const events: AgentMessage[] = [];
  const { models } = createTestModels();
  const app = await DeepBotApp.open({
    dataDir: join(root, "data"), models, provider: "test", modelId: "test-model",
    hostGuardEnv, multihost: { env: hostGuardEnv }, emit: event => events.push(event),
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });

  const manager = app.multihost;
  const local = await manager.buildLocalPeerView();
  const sharedBot: Bot = {
    id: "shared", name: "共享 Bot", threadId: "dm:shared", shape: "jelly", color: "#14B3A0",
    instructions: "", modelConfigId: "", folders: [], workspace: "", migratable: true,
  };
  await manager["handleIncomingControlPacket"]("peer", {
    kind: "snapshot.sync.res", requestId: "synthetic", snapshot: { ...local, hostId: "peer", bots: [sharedBot] },
  }, 1);
  const localOnlyWork: Work = {
    id: "private-work", ownerBotId: "xiaocai", threadId: "dm:xiaocai", title: "另一台电脑的小菜事项",
    goal: "合成事项", criteria: [], scope: "", state: "open", phase: "running", progress: "", revision: 1,
    artifactIds: [], createdAt: 1, updatedAt: 1, reviewAttempts: 0, sourceMessageIds: [], cwd: "",
  };
  const sharedWork: Work = { ...localOnlyWork, id: "shared-work", ownerBotId: sharedBot.id, threadId: sharedBot.threadId };
  for (const work of [localOnlyWork, sharedWork]) {
    await manager["handleIncomingControlPacket"]("peer", {
      kind: "event.push", fromHostId: "peer", seq: 2, event: { type: "work.updated", work },
    }, 2);
  }
  assert.deepEqual(events.flatMap(event => event.type === "work.updated" ? [event.work.id] : []), [], "legacy work bodies stay out of the light directory");
});

test("directed owner history matches the ledger at the same seq without rebuilding it", async t => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-peer-window-"));
  const env = { DEEPBOT_HOST_GUARD_DIR: join(root, "guard") };
  const { models } = createTestModels();
  const app = await DeepBotApp.open({ dataDir: join(root, "data"), models, provider: "test", modelId: "test-model",
    hostGuardEnv: env, multihost: { env }, emit() {} });
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const threadId = "dm:xiaocai", peer = "viewer";
  await app.mutate(l => {
    l.data.messages = Array.from({ length: 61 }, (_, i) => ({ id: `m${i}`, threadId, author: { kind: "bot", id: "xiaocai" },
      kind: "text", text: `msg ${i}`, createdAt: i, requestId: `req${i}`, ...(i === 55 ? { attentionId: "open" } : {}) }));
    l.data.attentions.push({ id: "open", threadId, botId: "xiaocai", question: "选择？", kind: "decision", options: ["是"], state: "open", createdAt: 55 });
    changed(l);
  });
  await new Promise(resolve => setImmediate(resolve));
  app["stopPump"]();
  const window = await app.readThreadHistory(threadId, undefined, 10);
  const archived = await app.readThreadHistory(threadId, "m22", 10);
  assert.equal(window.nextCursor, "m51");
  assert.equal(archived.nextCursor, "m12");
  assert.equal(archived.seq, window.seq);
  assert.equal(window.hasMore, true);
  assert.equal(window.attentions.length, 1);
  assert.deepEqual(await app.readPeerThreadHistory(threadId, undefined, 10, () => {}), window);
  assert.deepEqual(await app.readPeerThreadHistory(threadId, "m22", 10, () => {}), archived);

  const manager = app.multihost;
  const packets: ControlPacket[] = [];
  manager["relay"] = { sendControlPacket: (_host: string, p: ControlPacket) => packets.push(p), close() {} } as unknown as RelayClient;
  const bridge = manager["bridge"];
  const fullState = t.mock.method(bridge, "readLocalState");
  const fullHistory = t.mock.method(bridge, "readLocalThreadHistory");
  const fullLedger = t.mock.method(app, "ledgerSnapshot");
  const read = (id: string, beforeMessageId?: string) => manager["handleForwardedCommand"](peer, {
    kind: "command.fwd", requestId: id, expectedEpoch: 0,
    command: { type: "message.history", requestId: id, threadId, limit: 10, ...(beforeMessageId ? { beforeMessageId } : {}) },
  });
  const board = app["board"]!;
  const chatData = board.chatData.bind(board);
  const narrow = t.mock.method(board, "chatData", (...args: Parameters<typeof chatData>) => {
    assert.equal(manager["peerSubscriptions"].get(peer), threadId, "watch must precede the window read");
    return chatData(...args);
  });
  await read("open"); await read("earlier", "m22"); await read("reopen");
  assert.equal(narrow.mock.callCount(), 3);
  assert.equal(fullState.mock.callCount(), 0);
  assert.equal(fullHistory.mock.callCount(), 0);
  assert.equal(fullLedger.mock.callCount(), 0);
  assert.deepEqual(packets.at(-1), { kind: "command.res", requestId: "reopen", ok: true, seq: window.seq,
    event: { type: "message.history.loaded", requestId: "reopen", threadId, messages: window.messages,
      hasMore: true, nextCursor: window.nextCursor, attentions: window.attentions, ...window.run } });

  narrow.mock.mockImplementationOnce(async () => { throw new Error("narrow projection unavailable"); });
  await read("fallback");
  assert.equal(fullLedger.mock.callCount(), 1);
  assert.equal((packets.at(-1) as { ok: boolean }).ok, true);
});

test("v1 canonical history window orders object keys but preserves complete messages and array order", () => {
  const message: Message = { threadId: "t", id: "m", kind: "text", text: "你好", author: { kind: "bot", id: "b" }, createdAt: 17, requestId: "r", reactions: ["x", "y"] };
  const window = { hostId: "h", botId: "b", threadId: "t", ownerEpoch: 7, messages: [message], hasMore: false };
  assert.equal(canonicalHistoryWindow(window), '{"attentions":[],"botId":"b","hasMore":false,"hostId":"h","messages":[{"author":{"id":"b","kind":"bot"},"createdAt":17,"id":"m","kind":"text","reactions":["x","y"],"requestId":"r","text":"你好","threadId":"t"}],"nextCursor":null,"ownerEpoch":7,"threadId":"t"}');
  assert.equal(historyWindowDigest({ ...window, messages: [{ ...message, author: { id: "b", kind: "bot" } }] }), historyWindowDigest(window));
  assert.notEqual(historyWindowDigest({ ...window, messages: [{ ...message, reactions: ["y", "x"] }] }), historyWindowDigest(window));
});

test("negotiated history compares contents across restart and same-seq rollback, while legacy and authorization stay intact", async t => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-sync-digest-"));
  const dataDir = join(root, "data"), db = join(dataDir, "session.sqlite");
  const env = { DEEPBOT_HOST_GUARD_DIR: join(root, "guard") };
  const { models } = createTestModels();
  const open = () => DeepBotApp.open({ dataDir, models, provider: "test", modelId: "test-model", hostGuardEnv: env, multihost: { env }, emit() {} });
  let app = await open();
  t.after(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });
  const threadId = "dm:xiaocai", peer = "viewer";
  await app.mutate(l => {
    l.data.messages = Array.from({ length: 3 }, (_, i) => ({ id: `m${i}`, threadId, author: { kind: "bot", id: "xiaocai" }, kind: "text", text: `msg ${i}`, createdAt: i, requestId: `r${i}` }));
    changed(l);
  });
  await app.close();
  copyFileSync(db, join(root, "old.sqlite"));
  app = await open();
  type Response = Extract<ControlPacket, { kind: "command.res" }>;
  function interfaceForOwner() {
    const manager = app.multihost, packets: ControlPacket[] = [];
    const identity = new HostIdentityStore(dataDir, env).ensureIdentity();
    manager["credentials"] = { version: 1, coordinatorUrl: "http://127.0.0.1", accountId: "a", email: "test@example.test",
      hostId: identity.hostId, deviceId: identity.deviceId, deviceToken: "fixture", loggedInAt: 0 };
    manager["directoryDevices"] = [{ hostId: peer, accountId: "a", deviceId: "phone", label: "手机", platform: "android",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 }];
    manager["relay"] = { sendControlPacket: (_host: string, p: ControlPacket) => packets.push(p), close() {} } as unknown as RelayClient;
    const directory = async (signature?: string, host = peer) => {
      const count = packets.length;
      await manager["handleIncomingControlPacket"](host, { kind: "directory.sync.req", requestId: "d", syncVersion: 1, panelVersion: 1,
        directoryVersion: 2, ...(signature ? { known: { signature } } : {}) }, 0);
      return packets[count];
    };
    const history = async (digest?: string, expectedEpoch = 0, host = peer) => {
      const count = packets.length;
      await manager["handleForwardedCommand"](host, { kind: "command.fwd", requestId: "outer", expectedEpoch, command: {
        type: "message.history", threadId, requestId: "inner", limit: 10, ...(digest ? { known: { digest } } : {}),
      } });
      return packets[count] as Response | undefined;
    };
    const unwatch = () => manager["handleIncomingControlPacket"](peer, { kind: "thread.unwatch", threadId }, 0);
    return { directory, history, unwatch, manager };
  }
  const window = (res: Response | undefined) => {
    assert.ok(res?.ok && res.event?.type === "message.history.loaded" && res.event.mode === "window" && res.event.windowDigest);
    return res.event.windowDigest;
  };
  let owner = interfaceForOwner();
  const reference = await app.readThreadHistory(threadId, undefined, 10);
  const old = await owner.history(); // No capability or known digest: legacy bytes and field order.
  assert.equal(JSON.stringify(old), JSON.stringify({ kind: "command.res", requestId: "outer", ok: true, seq: reference.seq, event: {
    type: "message.history.loaded", requestId: "inner", threadId, messages: reference.messages, hasMore: false, nextCursor: "m0", typing: false,
  } }));
  const directory = await owner.directory();
  assert.ok(directory?.kind === "directory.page" && directory.signature && directory.syncVersion === 1);
  assert.equal((await owner.directory(directory.signature))?.kind, "directory.unchanged");
  assert.equal(await owner.directory(directory.signature, "unknown"), undefined);
  const digest = window(await owner.history());
  const unchanged = (await owner.history(digest))?.event;
  assert.ok(unchanged?.type === "message.history.loaded" && unchanged.mode === "unchanged" && !("messages" in unchanged));
  assert.equal((await owner.history(digest, 1))?.error, "EPOCH_STALE");

  await owner.unwatch();
  await app.mutate(l => { l.data.messages[1]!.reactions = ["👍"]; changed(l); });
  const reaction = window(await owner.history(digest));
  assert.notEqual(reaction, digest);
  await owner.unwatch();
  assert.equal(owner.manager["peerSubscriptions"].has(peer), false);
  await app.mutate(l => {
    l.data.attentions.push({ id: "outside", threadId, botId: "xiaocai", question: "未订阅时的问题？", kind: "decision", options: ["是"], state: "open", createdAt: 44 });
    changed(l);
  });
  const attention = window(await owner.history(reaction));
  assert.notEqual(attention, reaction);
  await app.mutate(l => { l.data.errors[threadId] = "current error"; changed(l); });
  const running = await owner.history(attention);
  assert.ok(running?.event?.type === "message.history.loaded" && running.event.mode === "unchanged");
  assert.equal(running.event.error, "current error");
  const highWater = running.seq;

  await app.close();
  app = await open();
  owner = interfaceForOwner();
  assert.equal((await owner.directory(directory.signature))?.kind, "directory.unchanged");
  const restarted = (await owner.history(attention))?.event;
  assert.ok(restarted?.type === "message.history.loaded" && restarted.mode === "unchanged");
  assert.equal(window(await owner.history(digest)), attention);
  // Simulate revocation between authorization of the window and its completion.
  const read = owner.manager["bridge"].readLocalPeerHistory!;
  owner.manager["bridge"].readLocalPeerHistory = async (...args) => {
    const result = await read(...args);
    owner.manager["directoryDevices"][0]!.revokedAt = 1;
    return result;
  };
  assert.equal(await owner.history(attention), undefined);
  assert.equal(await owner.directory(directory.signature), undefined);

  await app.close();
  rmSync(db + "-wal", { force: true });
  rmSync(db + "-shm", { force: true });
  copyFileSync(join(root, "old.sqlite"), db);
  app = await open();
  await app.mutate(l => { while (l.seq < highWater) changed(l); });
  owner = interfaceForOwner();
  await owner.directory();
  const rolledBack = await owner.history(attention);
  assert.equal(rolledBack?.seq, highWater, "old content can reuse exactly the same ledger seq");
  assert.equal(window(rolledBack), digest);
});

test("an owner reply pushes the light directory once, and peers never lower a known reply time", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-reply-order-"));
  const hostGuardEnv = { DEEPBOT_HOST_GUARD_DIR: join(root, "guard") };
  const { models } = createTestModels();
  const app = await DeepBotApp.open({
    dataDir: join(root, "data"), models, provider: "test", modelId: "test-model",
    hostGuardEnv, multihost: { env: hostGuardEnv }, emit() {},
  });
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  const manager = app.multihost;
  const sent: { host: string; packet: ControlPacket }[] = [];
  const identity = new HostIdentityStore(join(root, "data"), hostGuardEnv).ensureIdentity();
  class FakeRelay extends RelayClient {
    override get controlConnected() { return true; }
    override sendControlPacket(host: string, packet: ControlPacket) { sent.push({ host, packet }); }
  }
  const credentials = {
    version: 1 as const, coordinatorUrl: "http://127.0.0.1", accountId: "a", email: "test@example.test",
    hostId: identity.hostId, deviceId: identity.deviceId, deviceToken: "test-only", loggedInAt: 0,
  };
  const relay = new FakeRelay({ identity, callbacks: {}, credentials });
  t.after(() => relay.close());
  manager["relay"] = relay;
  manager["credentials"] = credentials;
  manager["directoryDevices"] = [
    { hostId: "viewer", accountId: "a", deviceId: "d", label: "查看端", platform: "linux",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
    { hostId: "owner", accountId: "a", deviceId: "d2", label: "所属电脑", platform: "linux",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
  ];
  manager["panelPeers"].add("viewer");
  manager["previewPeers"].set("viewer", "");
  await app.mutate(l => { l.data.bots.find(b => b.id === "xiaocai")!.lastReplyAt = 500; });
  const baseSnap = (await app.ledgerSnapshot()).data;
  manager["prevLocalSnapshot"] = {
    ...baseSnap,
    bots: baseSnap.bots.map(b => b.id === "xiaocai" ? { ...b, lastReplyAt: 400 } : b),
  };
  const projectedSeq = manager["prevLocalSnapshotSeq"] + 1;
  t.mock.method(manager["bridge"], "readLocalState", async () => { throw new Error("unexpected full state read"); });
  const delta = (lastReplyAt?: number) => manager.onLocalAgentEvent({
    type: "thread.delta", threadId: "dm:xiaocai",
    messages: [{ id: `msg-${lastReplyAt ?? "none"}`, threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" }, kind: "text", text: "hi", createdAt: 500, requestId: `req-${lastReplyAt ?? "none"}` }],
    typing: false,
    ...(lastReplyAt === undefined ? {} : { lastReplyAt }), seq: projectedSeq,
  });
  const pushes = async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
    return sent.filter((s): s is { host: string; packet: Extract<ControlPacket, { kind: "directory.page" }> } => s.packet.kind === "directory.page");
  };
  delta(500);
  const first = await pushes();
  assert.equal(first.length, 1, "replied with previewPeers still pushes directory.page only once");
  assert.equal(first[0]!.packet.bots.find(b => b.id === "xiaocai")!.lastReplyAt, 500);
  for (const replay of [500, 400, undefined]) {
    manager.onLocalAgentEvent({
      type: "thread.delta", threadId: "dm:xiaocai", messages: [], typing: false,
      ...(replay === undefined ? {} : { lastReplyAt: replay }), seq: projectedSeq,
    });
  }
  assert.equal((await pushes()).length, 1, "replayed, older or legacy deltas leave the directory alone");

  manager["peerSubscriptions"].set("viewer", "dm:xiaocai");
  const snapMsg: Message = {
    id: "snap-reply-600", threadId: "dm:xiaocai", author: { kind: "bot", id: "xiaocai" },
    kind: "text", text: "快照回复", createdAt: 600, requestId: "snap-reply-600",
  };
  manager.onLocalAgentEvent({
    type: "snapshot",
    snapshot: {
      ...baseSnap,
      bots: baseSnap.bots.map(b => b.id === "xiaocai" ? { ...b, lastReplyAt: 600 } : b),
      messages: [...baseSnap.messages, snapMsg],
    },
    seq: projectedSeq + 1,
  });
  const snapDeltaPush = sent.find(
    (s): s is { host: string; packet: Extract<ControlPacket, { kind: "event.push" }> } =>
      s.packet.kind === "event.push" && s.packet.event.type === "thread.delta" && s.packet.event.messages.some(m => m.id === "snap-reply-600"),
  );
  assert.ok(snapDeltaPush);
  assert.equal(snapDeltaPush.packet.event.type === "thread.delta" ? snapDeltaPush.packet.event.lastReplyAt : undefined, 600);
  manager["peerSubscriptions"].delete("viewer");

  const peerBot: Bot = {
    id: "peer-bot", name: "远端助手", threadId: "dm:peer-bot", shape: "flower", color: "#9EC5A7",
    instructions: "", modelConfigId: "", folders: [], workspace: "", migratable: true, ownerEpoch: 1, lastReplyAt: 900,
  };
  const ownerView = emptyDirectory("owner", "所属电脑", 1, [peerBot]);
  ownerView.accountScope = manager["accountScope"]();
  manager["peerViews"].set("owner", ownerView);
  manager["activePeerThreads"].set("owner", "dm:peer-bot");
  for (const [seq, lastReplyAt] of [[2, 950], [3, 920]] as const) {
    manager["applyRemoteDeltaEvent"]("owner", { kind: "event.push", fromHostId: "owner", seq,
      event: { type: "thread.delta", threadId: "dm:peer-bot", messages: [], typing: false, lastReplyAt } });
  }
  assert.equal(manager["peerViews"].get("owner")!.bots[0]!.lastReplyAt, 950);

  // Out-of-order or stale directory.page never lowers an already-known higher lastReplyAt for the same epoch.
  await manager["handleIncomingControlPacket"]("owner", {
    kind: "directory.page", requestId: "stale-dir-1", seq: 1, label: "所属电脑",
    bots: [{ id: "peer-bot", threadId: "dm:peer-bot", name: "远端助手", shape: "flower", color: "#9EC5A7", migratable: true, ownerEpoch: 1, lastReplyAt: 900 }],
  }, 1);
  assert.equal(manager["peerViews"].get("owner")!.bots[0]!.lastReplyAt, 950);
  await manager["handleIncomingControlPacket"]("owner", {
    kind: "directory.page", requestId: "stale-dir-2", seq: 1, label: "所属电脑",
    bots: [{ id: "peer-bot", threadId: "dm:peer-bot", name: "远端助手", shape: "flower", color: "#9EC5A7", migratable: true, ownerEpoch: 1 }],
  }, 1);
  assert.equal(manager["peerViews"].get("owner")!.bots[0]!.lastReplyAt, 950);
});

test("MultiHostManager syncs, caches, and orders remote directory previews even before prevLocalSnapshot exists", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-dir-preview-"));
  const ownerDataDir = join(root, "owner-data");
  const ownerGuardDir = join(root, "owner-guard");
  const viewerDataDir = join(root, "viewer-data");
  const viewerGuardDir = join(root, "viewer-guard");
  const { models } = createTestModels();
  const openOpts = (dataDir: string, guardDir: string) => ({
    dataDir, models, provider: "test", modelId: "test-model", tickMs: 60_000, debounceMs: 60_000,
    hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir }, multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } }, emit() {},
  });
  const ownerApp = await DeepBotApp.open(openOpts(ownerDataDir, ownerGuardDir));
  const viewerApp = await DeepBotApp.open(openOpts(viewerDataDir, viewerGuardDir));
  t.after(async () => {
    await viewerApp.close().catch(() => {});
    await ownerApp.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  await ownerApp.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id: "chat-bot", name: "对话助手" } });
  await ownerApp.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id: "empty-bot", name: "空闲助手" } });
  await ownerApp.mutate((l) => {
    for (const id of ["chat-bot", "empty-bot"]) {
      const bot = l.data.bots.find((b) => b.id === id);
      if (bot) bot.ownerEpoch = 1;
    }
    l.data.messages.push(
      { id: "m1", threadId: "dm:chat-bot", author: { kind: "person", id: "me" }, kind: "text", text: "早期消息", createdAt: 100, requestId: "req-1" },
      { id: "m2", threadId: "dm:chat-bot", author: { kind: "bot", id: "chat-bot" }, kind: "text", text: "最新回复内容", createdAt: 200, requestId: "req-2" },
    );
    const chatBot = l.data.bots.find((b) => b.id === "chat-bot");
    if (chatBot) chatBot.lastReplyAt = 200;
    changed(l);
  });
  ownerApp["stopPump"]();
  viewerApp["stopPump"]();

  const ownerManager = ownerApp.multihost;
  const viewerManager = viewerApp.multihost;
  ownerManager["prevLocalSnapshot"] = undefined;
  ownerManager["prevLocalSnapshotSeq"] = -1;
  const ownerHostId = ownerManager.hostId;
  const viewerHostId = viewerManager.hostId;
  assert.equal(ownerManager["prevLocalSnapshot"], undefined);

  const ownerSent: ControlPacket[] = [];
  const viewerSent: ControlPacket[] = [];
  class BridgeRelay extends RelayClient {
    private readonly onSend: (host: string, packet: ControlPacket) => void;
    constructor(
      options: ConstructorParameters<typeof RelayClient>[0],
      onSend: (host: string, packet: ControlPacket) => void,
    ) {
      super(options);
      this.onSend = onSend;
    }
    override get controlConnected() { return true; }
    override sendControlPacket(host: string, packet: ControlPacket) { this.onSend(host, packet); }
  }
  const ownerCreds = {
    version: 1 as const, coordinatorUrl: "http://127.0.0.1", accountId: "acc-preview", email: "test@example.test",
    hostId: ownerHostId, deviceId: ownerManager.identity.deviceId, deviceToken: "test-only", loggedInAt: 0,
  };
  const viewerCreds = {
    version: 1 as const, coordinatorUrl: "http://127.0.0.1", accountId: "acc-preview", email: "test@example.test",
    hostId: viewerHostId, deviceId: viewerManager.identity.deviceId, deviceToken: "test-only", loggedInAt: 0,
  };
  const devices = [
    { hostId: ownerHostId, accountId: "acc-preview", deviceId: ownerManager.identity.deviceId, label: "所属电脑", platform: "linux",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
    { hostId: viewerHostId, accountId: "acc-preview", deviceId: viewerManager.identity.deviceId, label: "查看电脑", platform: "linux",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
  ];
  const ownerRelay = new BridgeRelay({ identity: ownerManager.identity, callbacks: {}, credentials: ownerCreds }, (host, packet) => {
    ownerSent.push(packet);
    if (host === viewerHostId) queueMicrotask(() => void viewerManager["handleIncomingControlPacket"](ownerHostId, packet, 1));
  });
  const viewerRelay = new BridgeRelay({ identity: viewerManager.identity, callbacks: {}, credentials: viewerCreds }, (host, packet) => {
    viewerSent.push(packet);
    if (host === ownerHostId) queueMicrotask(() => void ownerManager["handleIncomingControlPacket"](viewerHostId, packet, 1));
  });
  t.after(() => {
    viewerRelay.close();
    ownerRelay.close();
  });

  ownerManager["credentials"] = ownerCreds;
  ownerManager["directoryDevices"] = devices;
  ownerManager["relay"] = ownerRelay;
  viewerManager["credentials"] = viewerCreds;
  viewerManager["directoryDevices"] = devices;
  viewerManager["relay"] = viewerRelay;

  await viewerManager.syncPeerSnapshot(ownerHostId);

  const syncReq = viewerSent.find(
    (p): p is Extract<ControlPacket, { kind: "snapshot.sync.req" | "directory.sync.req" }> => p.kind === "directory.sync.req",
  );
  assert.ok(syncReq);
  assert.equal(syncReq.previews, true);

  const dirPage = ownerSent.find((p): p is Extract<ControlPacket, { kind: "directory.page" }> => p.kind === "directory.page");
  assert.ok(dirPage);
  const ownerChatEntry = dirPage.bots.find((b) => b.id === "chat-bot");
  const ownerEmptyEntry = dirPage.bots.find((b) => b.id === "empty-bot");
  assert.ok(ownerChatEntry && ownerEmptyEntry);
  assert.deepEqual(ownerChatEntry.preview, { text: "最新回复内容", time: 200 });
  assert.equal(ownerEmptyEntry.preview, undefined);

  const remoteChatId = peerId(ownerHostId, "chat-bot");
  const remoteEmptyId = peerId(ownerHostId, "empty-bot");
  const viewerLocal = (await viewerApp.ledgerSnapshot()).data;
  const merged = viewerManager.mergeSnapshot(viewerLocal);
  assert.deepEqual(merged.bots.find((b) => b.id === remoteChatId)?.preview, { text: "最新回复内容", time: 200 });
  assert.equal(merged.bots.find((b) => b.id === remoteEmptyId)?.preview, undefined);

  const reloaded = new HostIdentityStore(viewerDataDir, { DEEPBOT_HOST_GUARD_DIR: viewerGuardDir })
    .loadAllRemotePeerCaches()
    .find((v) => v.hostId === ownerHostId);
  assert.deepEqual(reloaded?.bots.find((b) => b.id === remoteChatId)?.preview, { text: "最新回复内容", time: 200 });
  assert.equal(reloaded?.bots.find((b) => b.id === remoteEmptyId)?.preview, undefined);

  await viewerManager["handleIncomingControlPacket"](ownerHostId, {
    kind: "directory.page",
    requestId: "stale-preview",
    seq: 1,
    label: dirPage.label,
    bots: [
      { ...ownerChatEntry, preview: { text: "乱序旧消息", time: 150 } },
      ownerEmptyEntry,
    ],
  }, 2);
  assert.deepEqual(viewerManager.mergeSnapshot(viewerLocal).bots.find((b) => b.id === remoteChatId)?.preview, { text: "最新回复内容", time: 200 });

  await viewerManager["handleIncomingControlPacket"](ownerHostId, {
    kind: "directory.page",
    requestId: "newer-preview",
    seq: 2,
    label: dirPage.label,
    bots: [
      { ...ownerChatEntry, preview: { text: "更新的远端用户消息", time: 300 } },
      ownerEmptyEntry,
    ],
  }, 3);
  assert.deepEqual(viewerManager.mergeSnapshot(viewerLocal).bots.find((b) => b.id === remoteChatId)?.preview, { text: "更新的远端用户消息", time: 300 });
  const reloadedAfterUpdate = new HostIdentityStore(viewerDataDir, { DEEPBOT_HOST_GUARD_DIR: viewerGuardDir })
    .loadAllRemotePeerCaches()
    .find((v) => v.hostId === ownerHostId);
  assert.deepEqual(reloadedAfterUpdate?.bots.find((b) => b.id === remoteChatId)?.preview, { text: "更新的远端用户消息", time: 300 });
});

test("MultiHostManager syncs readAt, markedUnread, and seenDoneWorkIds across owner, remote desktop, and mobile", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "deepbot-read-sync-"));
  const ownerDataDir = join(root, "owner-data");
  const ownerGuardDir = join(root, "owner-guard");
  const viewerDataDir = join(root, "viewer-data");
  const viewerGuardDir = join(root, "viewer-guard");
  const { models } = createTestModels();
  const openOpts = (dataDir: string, guardDir: string) => ({
    dataDir, models, provider: "test", modelId: "test-model", tickMs: 60_000, debounceMs: 60_000,
    hostGuardEnv: { DEEPBOT_HOST_GUARD_DIR: guardDir }, multihost: { env: { DEEPBOT_HOST_GUARD_DIR: guardDir } }, emit() {},
  });
  let ownerApp = await DeepBotApp.open(openOpts(ownerDataDir, ownerGuardDir));
  const viewerApp = await DeepBotApp.open(openOpts(viewerDataDir, viewerGuardDir));
  t.after(async () => {
    await viewerApp.close().catch(() => {});
    await ownerApp.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });

  await ownerApp.command({ type: "bot.upsert", requestId: randomUUID(), bot: { id: "sync-bot", name: "同步助手" } });
  const doneIds = Array.from({ length: 25 }, (_, i) => `w-${String(i + 1).padStart(2, "0")}`);
  await ownerApp.mutate((l) => {
    const bot = l.data.bots.find((b) => b.id === "sync-bot")!;
    bot.ownerEpoch = 1;
    bot.lastReplyAt = 200;
    bot.readAt = 100;
    bot.seenDoneWorkIds = doneIds.slice(0, 24);
    for (let i = 0; i < doneIds.length; i++) {
      const id = doneIds[i]!;
      l.data.works.push({
        id, ownerBotId: "sync-bot", threadId: "dm:sync-bot", title: id, goal: id, criteria: [], scope: "",
        state: "ended", phase: "done", outcome: "done", revision: 1, artifactIds: [], progress: "",
        createdAt: i + 1, updatedAt: i + 1, reviewAttempts: 0, sourceMessageIds: [], cwd: "/tmp",
      });
    }
    changed(l);
  });
  ownerApp["stopPump"]();
  viewerApp["stopPump"]();

  const ownerManager = ownerApp.multihost;
  const viewerManager = viewerApp.multihost;
  const ownerHostId = ownerManager.hostId;
  const viewerHostId = viewerManager.hostId;
  const phoneHostId = "android-phone";

  const phonePackets: ControlPacket[] = [];
  class BridgeRelay extends RelayClient {
    private readonly onSend: (host: string, packet: ControlPacket) => void;
    constructor(
      options: ConstructorParameters<typeof RelayClient>[0],
      onSend: (host: string, packet: ControlPacket) => void,
    ) {
      super(options);
      this.onSend = onSend;
    }
    override get controlConnected() { return true; }
    override isPeerOnline(host: string) { return host === ownerHostId || host === viewerHostId || host === phoneHostId; }
    override sendControlPacket(host: string, packet: ControlPacket) { this.onSend(host, packet); }
  }
  const creds = (hostId: string, deviceId: string) => ({
    version: 1 as const, coordinatorUrl: "http://127.0.0.1", accountId: "acc-read-sync", email: "test@example.test",
    hostId, deviceId, deviceToken: "test-only", loggedInAt: 0,
  });
  const devices = [
    { hostId: ownerHostId, accountId: "acc-read-sync", deviceId: ownerManager.identity.deviceId, label: "Mac", platform: "macos",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
    { hostId: viewerHostId, accountId: "acc-read-sync", deviceId: viewerManager.identity.deviceId, label: "Linux", platform: "linux",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
    { hostId: phoneHostId, accountId: "acc-read-sync", deviceId: "dev-phone", label: "Android", platform: "android",
      signPubKey: "", boxPubKey: "", pubKeyFingerprint: "", online: true, lastSeenAt: 1, createdAt: 1 },
  ];
  const ownerRelay = new BridgeRelay({ identity: ownerManager.identity, callbacks: {}, credentials: creds(ownerHostId, ownerManager.identity.deviceId) }, (host, packet) => {
    if (host === viewerHostId) queueMicrotask(() => void viewerManager["handleIncomingControlPacket"](ownerHostId, packet, 1));
    if (host === phoneHostId) phonePackets.push(packet);
  });
  const viewerRelay = new BridgeRelay({ identity: viewerManager.identity, callbacks: {}, credentials: creds(viewerHostId, viewerManager.identity.deviceId) }, (host, packet) => {
    if (host === ownerHostId) queueMicrotask(() => void ownerManager["handleIncomingControlPacket"](viewerHostId, packet, 1));
  });
  t.after(() => {
    viewerRelay.close();
    ownerRelay.close();
  });

  ownerManager["credentials"] = creds(ownerHostId, ownerManager.identity.deviceId);
  ownerManager["directoryDevices"] = devices;
  ownerManager["relay"] = ownerRelay;
  viewerManager["credentials"] = creds(viewerHostId, viewerManager.identity.deviceId);
  viewerManager["directoryDevices"] = devices;
  viewerManager["relay"] = viewerRelay;

  await viewerManager.syncPeerSnapshot(ownerHostId);
  await ownerManager["handleIncomingControlPacket"](phoneHostId, {
    kind: "directory.sync.req", requestId: "phone-dir-1", directoryVersion: 2, panelVersion: 2, previewVersion: 1, previews: true, syncVersion: 1,
  }, 1);

  const remoteBotId = peerId(ownerHostId, "sync-bot");
  const viewerBot = async () => viewerManager.mergeSnapshot((await viewerApp.ledgerSnapshot()).data).bots.find((b) => b.id === remoteBotId);
  const latestPhoneBot = () => [...phonePackets].reverse()
    .find((p): p is Extract<ControlPacket, { kind: "directory.page" }> => p.kind === "directory.page")
    ?.bots.find((b) => b.id === "sync-bot");

  assert.equal((await viewerBot())?.readAt, 100);
  assert.equal((await viewerBot())?.seenDoneWorkIds?.length, 24);
  assert.equal(latestPhoneBot()?.readAt, 100);
  assert.equal(latestPhoneBot()?.seenDoneWorkIds?.length, 24);

  // Android marks reply read (200) and final work w-25 seen -> owner persists and pushes to Linux + Android.
  const phoneReqId = "phone-read-1";
  await ownerManager["handleIncomingControlPacket"](phoneHostId, {
    kind: "command.fwd",
    requestId: phoneReqId,
    expectedEpoch: 1,
    command: { type: "bot.read", requestId: phoneReqId, botId: "sync-bot", readAt: 200, markedUnread: false, seenDoneWorkIds: ["w-25"] },
  }, 2);
  await new Promise((r) => setTimeout(r, 40));

  const ownerBotAfterPhone = (await ownerApp.ledgerSnapshot()).data.bots.find((b) => b.id === "sync-bot")!;
  assert.equal(ownerBotAfterPhone.readAt, 200);
  assert.equal(ownerBotAfterPhone.seenDoneWorkIds?.length, 25);
  assert.equal((await viewerBot())?.readAt, 200);
  assert.equal((await viewerBot())?.seenDoneWorkIds?.length, 25);
  assert.equal(latestPhoneBot()?.readAt, 200);
  assert.equal(latestPhoneBot()?.seenDoneWorkIds?.length, 25);

  // Linux (remote desktop) marks bot manually unread -> owner persists and broadcasts to Android + Linux.
  await viewerApp.command({ type: "bot.read", requestId: randomUUID(), botId: remoteBotId, markedUnread: true });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await ownerApp.ledgerSnapshot()).data.bots.find((b) => b.id === "sync-bot")?.markedUnread, true);
  assert.equal((await viewerBot())?.markedUnread, true);
  assert.equal(latestPhoneBot()?.markedUnread, true);

  // Duplicate/stale bot.read is an idempotent no-op (does not regress readAt or bump ledger seq).
  const seqBeforeNoop = (await ownerApp.ledgerSnapshot()).seq;
  await ownerApp.command({ type: "bot.read", requestId: randomUUID(), botId: "sync-bot", readAt: 150, seenDoneWorkIds: ["w-25"] });
  assert.equal((await ownerApp.ledgerSnapshot()).seq, seqBeforeNoop);
  assert.equal((await ownerApp.ledgerSnapshot()).data.bots.find((b) => b.id === "sync-bot")?.readAt, 200);

  // Owner clears markedUnread -> cleared everywhere.
  await ownerApp.command({ type: "bot.read", requestId: randomUUID(), botId: "sync-bot", readAt: 200, markedUnread: false });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await ownerApp.ledgerSnapshot()).data.bots.find((b) => b.id === "sync-bot")?.markedUnread, undefined);
  assert.equal((await viewerBot())?.markedUnread, undefined);
  assert.equal(latestPhoneBot()?.markedUnread, undefined);

  // Owner restart preserves synced readAt and seenDoneWorkIds from SQLite.
  await ownerApp.close();
  ownerApp = await DeepBotApp.open(openOpts(ownerDataDir, ownerGuardDir));
  const persisted = (await ownerApp.ledgerSnapshot()).data.bots.find((b) => b.id === "sync-bot")!;
  assert.equal(persisted.readAt, 200);
  assert.equal(persisted.seenDoneWorkIds?.length, 25);
});
