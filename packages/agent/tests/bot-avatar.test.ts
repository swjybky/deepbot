import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { Api, Model } from "@earendil-works/pi-ai";
import { DeepBotApp } from "../src/runtime/app.ts";
import {
  BLOUB_EXPRESSIONS,
  BLOUB_MATERIALS,
  BLOUB_SHAPES,
  BLOUB_VIEWS,
  BOT_AVATAR_STYLES,
} from "../src/protocol.ts";
import {
  DEFAULT_BLOUB_COLOR,
  DEFAULT_BLOUB_EXPRESSION,
  DEFAULT_BLOUB_MATERIAL,
  DEFAULT_BLOUB_SHAPE,
  LEGACY_SHAPE_TO_BLOUB,
  LEGACY_STYLE_TO_BLOUB,
  bloubFromSeed,
  normalizeUserBloubAvatar,
  randomBloubAvatar,
  resolveBloubShape,
  resolveBotBloub,
  resolveUserBloub,
} from "../src/bloub-avatar.ts";
import { generateHostKeyPairs } from "../src/multihost/crypto.ts";
import { createShareProof, parseShareLink, verifySharePreview } from "../src/multihost/share-link.ts";
import { ShareCoordinator, type ShareHost } from "../src/multihost/share-coordinator.ts";
import { PeerRpcCoordinator } from "../src/multihost/peer-rpc.ts";
import type { AccountCredentials, ControlPacket, HostIdentity, PeerBotView, RelayShareDirectory } from "../src/multihost/types.ts";
import { isAgentMessage } from "../src/wire.ts";
import { normalizeStoredBotAvatar } from "../src/runtime/bot-avatar.ts";
import { compactDirectory, directoryBot } from "../src/multihost/peer-directory.ts";

const samplePngPath = resolve(import.meta.dirname, "../../../apps/desktop/tests/fixtures/bot-avatar-sample.png");
const samplePngDataUri = `data:image/png;base64,${readFileSync(samplePngPath).toString("base64")}`;

function mockModels() {
  const model: Model<Api> = {
    id: "test-model",
    name: "Test",
    api: "openai-completions",
    provider: "test",
    baseUrl: "http://127.0.0.1:1/v1",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
  };
  const stream = () => new AssistantMessageEventStream();
  const models = createModels();
  models.setProvider(
    createProvider({
      id: "test",
      models: [model],
      api: { stream, streamSimple: stream },
      auth: {
        apiKey: {
          name: "test",
          login: async () => ({ type: "api_key", key: "test" }),
          resolve: async () => ({ auth: { apiKey: "test" } }),
        },
      },
    }),
  );
  return models;
}

async function openTestApp(dataDir: string) {
  return DeepBotApp.open({
    dataDir,
    models: mockModels(),
    provider: "test",
    modelId: "test-model",
    debounceMs: 10,
    tickMs: 20,
    emit: () => {},
  });
}

test("bot.upsert persists built-in 2D avatarStyle and custom avatarImage, preserves on unrelated updates, and clears back to built-in 2D", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-bot-avatar-"));
  let app = await openTestApp(dataDir);
  try {
    // Create a bot with a no-eye built-in 2D style and a custom local image.
    await app.command({
      type: "bot.upsert",
      requestId: "avatar-create",
      bot: {
        id: "custom-bot",
        name: "小团子",
        shape: "cloud",
        color: "#8B5CF6",
        avatarStyle: "blush",
        avatarImage: samplePngDataUri,
      },
    });

    let snap = (await app.ledgerSnapshot()).data;
    let bot = snap.bots.find((b) => b.id === "custom-bot");
    assert.ok(bot, "bot should exist after create");
    assert.equal(bot.avatarStyle, "blush");
    assert.equal(bot.avatarImage, samplePngDataUri);

    // Unrelated update (rename) preserves both avatarStyle and avatarImage.
    await app.command({
      type: "bot.upsert",
      requestId: "avatar-rename",
      bot: {
        id: "custom-bot",
        name: "小团子 Pro",
      },
    });
    snap = (await app.ledgerSnapshot()).data;
    bot = snap.bots.find((b) => b.id === "custom-bot");
    assert.equal(bot?.name, "小团子 Pro");
    assert.equal(bot?.avatarStyle, "blush");
    assert.equal(bot?.avatarImage, samplePngDataUri);

    // Multi-host directory projection carries both avatarStyle and avatarImage for mobile/peers.
    const dirBot = directoryBot(bot!);
    assert.equal(dirBot.avatarStyle, "blush");
    assert.equal(dirBot.avatarImage, samplePngDataUri);
    const page = compactDirectory(
      {
        hostId: "h1",
        hostLabel: "dev",
        seq: 1,
        bots: [bot!],
        threads: [],
        messages: [],
        works: [],
        assignments: [],
        attentions: [],
        artifacts: [],
        rules: [],
        routines: [],
        memories: [],
        typing: {},
        errors: {},
      },
      "req-dir",
    );
    assert.equal(page.bots[0]?.avatarStyle, "blush");
    assert.equal(page.bots[0]?.avatarImage, samplePngDataUri);

    // Switch back to built-in 2D style by setting avatarImage: null and changing avatarStyle.
    await app.command({
      type: "bot.upsert",
      requestId: "avatar-reset",
      bot: {
        id: "custom-bot",
        name: "小团子 Pro",
        avatarStyle: "minimal",
        avatarImage: null,
      },
    });
    snap = (await app.ledgerSnapshot()).data;
    bot = snap.bots.find((b) => b.id === "custom-bot");
    assert.equal(bot?.avatarStyle, "minimal");
    assert.equal(bot?.avatarImage, undefined);

    // Reopen from disk to prove persistence across sidecar restart.
    await app.close();
    app = await openTestApp(dataDir);
    const restored = (await app.ledgerSnapshot()).data.bots.find((b) => b.id === "custom-bot");
    assert.equal(restored?.avatarStyle, "minimal");
    assert.equal(restored?.avatarImage, undefined);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("bot.upsert rejects unsupported avatarStyle and invalid non-image avatarImage payloads at the boundary", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-bot-avatar-err-"));
  const app = await openTestApp(dataDir);
  try {
    for (const style of BOT_AVATAR_STYLES) {
      await app.command({
        type: "bot.upsert",
        requestId: `style-${style}`,
        bot: { id: "xiaocai", name: "小菜", avatarStyle: style },
      });
    }
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-style",
        bot: { id: "xiaocai", name: "小菜", avatarStyle: "scary-3d-eyeball" },
      }),
      /头像款式/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-svg-image",
        bot: { id: "xiaocai", name: "小菜", avatarImage: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
      }),
      /头像图片格式无效/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-magic-image",
        bot: { id: "xiaocai", name: "小菜", avatarImage: `data:image/png;base64,${Buffer.from("not-a-png").toString("base64")}` },
      }),
      /无法读取图片/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-shape",
        bot: { id: "xiaocai", name: "小菜", shape: "banana-shark" },
      }),
      /头像形状/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-expression",
        bot: { id: "xiaocai", name: "小菜", avatarExpression: "laser-eyes" },
      }),
      /头像表情/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-material",
        bot: { id: "xiaocai", name: "小菜", avatarMaterial: "chrome-3d" },
      }),
      /头像材质/,
    );
    await assert.rejects(
      app.command({
        type: "bot.upsert",
        requestId: "bad-view",
        bot: { id: "xiaocai", name: "小菜", avatarView: "back" },
      }),
      /头像视角/,
    );
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Bloub defaults, explicit expression/material/view persistence, legacy migration idempotency, and directory projection", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-bloub-avatar-"));
  let app = await openTestApp(dataDir);
  try {
    // Default new bootstrap bot uses Bloub recommended defaults.
    let snap = (await app.ledgerSnapshot()).data;
    const xiaocai = snap.bots.find((b) => b.id === "xiaocai");
    assert.ok(xiaocai, "xiaocai should exist");
    assert.equal(xiaocai.shape, DEFAULT_BLOUB_SHAPE);
    assert.equal(xiaocai.color, DEFAULT_BLOUB_COLOR);
    assert.equal(xiaocai.avatarExpression, DEFAULT_BLOUB_EXPRESSION);
    assert.equal(xiaocai.avatarMaterial, DEFAULT_BLOUB_MATERIAL);

    // Legacy shape (jelly) + legacy style (spark) + legacy color (#F4B860) normalize idempotently while keeping color.
    await app.command({
      type: "bot.upsert",
      requestId: "legacy-create",
      bot: {
        id: "legacy-jelly",
        name: "老果冻",
        shape: "jelly",
        color: "#F4B860",
        avatarStyle: "spark",
      },
    });
    snap = (await app.ledgerSnapshot()).data;
    const migrated = snap.bots.find((b) => b.id === "legacy-jelly");
    assert.equal(migrated?.shape, "octopus");
    assert.equal(migrated?.color, "#F4B860");
    assert.equal(migrated?.avatarStyle, "spark");
    assert.equal(migrated?.avatarMaterial, "sticker");
    assert.equal(migrated?.avatarExpression, "curious");

    // Explicit Bloub fields persist, survive rename, and flow through multi-host directory projection.
    await app.command({
      type: "bot.upsert",
      requestId: "bloub-create",
      bot: {
        id: "bloub-bot",
        name: "小布",
        shape: "ghost",
        color: "#905afa",
        avatarExpression: "unsure",
        avatarMaterial: "matrix",
        avatarView: "up",
      },
    });
    await app.command({
      type: "bot.upsert",
      requestId: "bloub-rename",
      bot: {
        id: "bloub-bot",
        name: "小布 Pro",
      },
    });
    snap = (await app.ledgerSnapshot()).data;
    const bloubBot = snap.bots.find((b) => b.id === "bloub-bot");
    assert.ok(bloubBot);
    assert.equal(bloubBot.shape, "ghost");
    assert.equal(bloubBot.avatarExpression, "unsure");
    assert.equal(bloubBot.avatarMaterial, "matrix");
    assert.equal(bloubBot.avatarView, "up");

    const dirBot = directoryBot(bloubBot);
    assert.equal(dirBot.avatarExpression, "unsure");
    assert.equal(dirBot.avatarMaterial, "matrix");
    assert.equal(dirBot.avatarView, "up");

    const page = compactDirectory(
      {
        hostId: "h1",
        hostLabel: "dev",
        seq: 1,
        bots: [bloubBot],
        threads: [],
        messages: [],
        works: [],
        assignments: [],
        attentions: [],
        artifacts: [],
        rules: [],
        routines: [],
        memories: [],
        typing: {},
        errors: {},
      },
      "req-bloub-dir",
    );
    assert.equal(page.bots[0]?.avatarExpression, "unsure");
    assert.equal(page.bots[0]?.avatarMaterial, "matrix");
    assert.equal(page.bots[0]?.avatarView, "up");

    // Reopen from disk to prove persistence across sidecar restart.
    await app.close();
    app = await openTestApp(dataDir);
    const restored = (await app.ledgerSnapshot()).data.bots.find((b) => b.id === "bloub-bot");
    assert.equal(restored?.shape, "ghost");
    assert.equal(restored?.avatarExpression, "unsure");
    assert.equal(restored?.avatarMaterial, "matrix");
    assert.equal(restored?.avatarView, "up");
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("normalizeStoredBotAvatar, legacy tables, and deterministic seeds are pure and idempotent", () => {
  assert.equal(BLOUB_SHAPES.length, 14);
  assert.equal(BLOUB_EXPRESSIONS.length, 9);
  assert.equal(BLOUB_MATERIALS.length, 4);
  assert.equal(BLOUB_VIEWS.length, 4);

  for (const [oldShape, newShape] of Object.entries(LEGACY_SHAPE_TO_BLOUB)) {
    assert.equal(resolveBloubShape(oldShape), newShape);
    assert.equal(resolveBloubShape(newShape), newShape);
  }
  for (const [oldStyle, mapped] of Object.entries(LEGACY_STYLE_TO_BLOUB)) {
    const resolved = resolveBotBloub({ shape: "jelly", color: "#9EC5A7", avatarStyle: oldStyle });
    assert.equal(resolved.shape, "octopus");
    assert.equal(resolved.color, "#9EC5A7");
    assert.equal(resolved.material, mapped.material);
    assert.equal(resolved.expression, mapped.expression);
  }

  const stored = {
    id: "stored-legacy",
    threadId: "dm:stored-legacy",
    name: "旧数据",
    shape: "wave",
    color: "#F4B860",
    avatarStyle: "visor",
    instructions: "",
    modelConfigId: "default",
    folders: [],
    workspace: "/tmp/ws",
  };
  assert.equal(normalizeStoredBotAvatar(stored), true);
  assert.equal(stored.shape, "ghost");
  assert.equal(stored.color, "#F4B860");
  assert.equal((stored as { avatarMaterial?: string }).avatarMaterial, "matrix");
  assert.equal((stored as { avatarExpression?: string }).avatarExpression, "natural");
  // Second pass is a pure no-op (idempotent).
  assert.equal(normalizeStoredBotAvatar(stored), false);

  assert.deepEqual(bloubFromSeed("same-seed", "user"), bloubFromSeed("same-seed", "user"));
});

test("randomBloubAvatar and user Bloub avatar customization validate boundaries cleanly", () => {
  const base = {
    shape: "cloud" as const,
    color: "#1e86fc",
    expression: "natural" as const,
    material: "flat" as const,
  };
  // Even with a constant RNG that picks the same elements, fallback guarantees a fresh combo.
  const next = randomBloubAvatar(base, () => 0);
  assert.ok((BLOUB_SHAPES as readonly string[]).includes(next.shape));
  assert.ok((BLOUB_EXPRESSIONS as readonly string[]).includes(next.expression));
  assert.ok(["flat", "sticker", "matrix"].includes(next.material));
  assert.ok(
    next.shape !== base.shape ||
      next.color.toLowerCase() !== base.color.toLowerCase() ||
      next.expression !== base.expression ||
      next.material !== base.material,
  );

  assert.deepEqual(
    normalizeUserBloubAvatar({
      shape: "octopus",
      color: "#905afa",
      expression: "smile",
      material: "sticker",
    }),
    {
      shape: "octopus",
      color: "#905afa",
      expression: "smile",
      material: "sticker",
    },
  );
  assert.equal(normalizeUserBloubAvatar({ shape: "invalid", color: "#905afa", expression: "smile", material: "flat" }), null);
  assert.equal(normalizeUserBloubAvatar({ shape: "cloud", color: "not-hex", expression: "smile", material: "flat" }), null);
  assert.equal(normalizeUserBloubAvatar({ shape: "cloud", color: "#905afa", expression: "smile", material: "plush" }), null);

  const customized = resolveUserBloub("alice@example.test", {
    shape: "spark",
    color: "#15b8a3",
    expression: "curious",
    material: "matrix",
  });
  assert.equal(customized.shape, "spark");
  assert.equal(customized.color, "#15b8a3");
  assert.equal(customized.expression, "curious");
  assert.equal(customized.material, "matrix");
});

test("ShareCard v1/v2 signing, wire decoding, and ShareCoordinator directory sync preserve Bloub avatar fields", async () => {
  const coordinatorUrl = "https://coord.example.test";
  const keys = generateHostKeyPairs();
  const identity: HostIdentity = {
    version: 1,
    hostId: "host-owner",
    deviceId: "dev-owner",
    label: "主电脑",
    platform: "linux",
    createdAt: 1,
    ...keys,
  };
  const creds: AccountCredentials = {
    version: 1,
    coordinatorUrl,
    accountId: "acct-owner",
    email: "owner@example.test",
    hostId: identity.hostId,
    deviceId: identity.deviceId,
    deviceToken: "tok",
    loggedInAt: 1,
  };

  // v2 Bloub ShareCard verifies cleanly and rejects any tampered Bloub field.
  const v2Card = {
    botId: "bot-bloub",
    name: "小章鱼",
    shape: "octopus",
    color: "#905afa",
    avatarExpression: "curious" as const,
    avatarMaterial: "sticker" as const,
    avatarView: "up" as const,
    ownerName: "owner",
    hostLabel: identity.label,
  };
  const v2Proof = createShareProof(v2Card, 2, creds, identity);
  const { createHash } = await import("node:crypto");
  const signKeyTag = createHash("sha256").update(Buffer.from(identity.signPubKey, "base64")).digest("base64url");
  const validInviteId = `${v2Proof.body.serviceTag}~${signKeyTag}~${"D".repeat(24)}`;
  const v2Link = `deepbot://share/${validInviteId}#${v2Proof.secret}.${v2Proof.hostKeyFp}`;
  const v2Preview = {
    ownerAccountId: creds.accountId,
    card: v2Card,
    cardSignature: v2Proof.body.cardSignature,
    home: { hostId: identity.hostId, signPubKey: identity.signPubKey, boxPubKey: identity.boxPubKey, ownerEpoch: 2, online: true },
    expiresAt: Date.now() + 60_000,
    remainingSeconds: 60,
  };
  verifySharePreview(v2Preview, parseShareLink(v2Link, coordinatorUrl));
  assert.throws(
    () =>
      verifySharePreview(
        { ...v2Preview, card: { ...v2Card, avatarMaterial: "matrix" } },
        parseShareLink(v2Link, coordinatorUrl),
      ),
    { code: "SHARE_HOST_KEY_MISMATCH" },
  );

  // Legacy v1 ShareCard (no Bloub fields) remains verifiable.
  const v1Card = {
    botId: "bot-legacy",
    name: "旧卡",
    shape: "flower",
    color: "#14B3A0",
    ownerName: "owner",
    hostLabel: identity.label,
  };
  const v1Proof = createShareProof(v1Card, 0, creds, identity);
  const v1Link = `deepbot://share/${v1Proof.body.serviceTag}~${signKeyTag}~${"E".repeat(24)}#${v1Proof.secret}.${v1Proof.hostKeyFp}`;
  verifySharePreview(
    {
      ownerAccountId: creds.accountId,
      card: v1Card,
      cardSignature: v1Proof.body.cardSignature,
      home: { hostId: identity.hostId, signPubKey: identity.signPubKey, boxPubKey: identity.boxPubKey, ownerEpoch: 0, online: true },
      expiresAt: Date.now() + 60_000,
      remainingSeconds: 60,
    },
    parseShareLink(v1Link, coordinatorUrl),
  );

  // Wire validator accepts Bloub ShareCard fields and rejects invalid enums.
  assert.equal(
    isAgentMessage({
      type: "share.inspected",
      seq: 1,
      requestId: "req-1",
      preview: {
        ownerAccountId: creds.accountId,
        card: v2Card,
        expiresAt: 1000,
        remainingSeconds: 60,
        online: true,
      },
    }),
    true,
  );
  assert.equal(
    isAgentMessage({
      type: "share.inspected",
      seq: 2,
      requestId: "req-2",
      preview: {
        ownerAccountId: creds.accountId,
        card: { ...v2Card, avatarMaterial: "neon-invalid" },
        expiresAt: 1000,
        remainingSeconds: 60,
        online: true,
      },
    }),
    false,
  );

  // ShareCoordinator projects Bloub card fields into guest peerViews and updates/clears avatar fields on directory res.
  const peerViews = new Map<string, PeerBotView>();
  const sentPackets: ControlPacket[] = [];
  const fakeHost = {
    store: { readHostGuard: () => ({}) },
    identity,
    bridge: {
      readLocalState: async () => ({ seq: 1, snapshot: { bots: [], works: [] } }),
      emitRaw: () => {},
    },
    filePreviews: { capable: new Set<string>(), downloadCapable: new Set<string>(), revoke: () => {} },
    peerViews,
    syncedPeers: new Set<string>(),
    panelPeers: new Set<string>(),
    panelV2Peers: new Set<string>(),
    directoryRequests: new Map(),
    directorySignatures: new Map(),
    peerDirectoryProofs: new Map(),
    activePeerThreads: new Map(),
    recentRequests: new Map(),
    peerSubscriptions: new Map(),
    outboundStreams: new Map(),
    credentials: () => creds,
    relay: () => ({
      isPeerOnline: () => true,
      sendControlPacket: (_peer: string, packet: ControlPacket) => {
        sentPackets.push(packet);
      },
    }),
    isConnected: () => true,
    isClosing: () => false,
    accountScope: () => "scope",
    lastLocalSeq: () => 1,
    prevLocalSnapshot: () => ({ snapshot: undefined, seq: 1 }),
    nextEmitSeq: (s: number) => s + 1,
    clearPeerSession: () => {},
    assertLocalTarget: () => {},
    sendRpc: async () => ({ kind: "directory.unchanged", requestId: "r", seq: 1, syncVersion: 1, signature: "s" }),
    resumePeerThread: () => {},
    respondToPanel: async () => {},
    servePeerImage: async () => {},
    handlePeerHistory: async () => {},
    emitMergedSnapshotNow: () => {},
  } as unknown as ShareHost;

  const coordinator = new ShareCoordinator(fakeHost);
  const shareDir: RelayShareDirectory = {
    owned: [],
    received: [
      {
        grant: {
          grantId: "g-bloub",
          ownerAccountId: "acct-owner",
          guestAccountId: "acct-guest",
          ownerName: "owner",
          guestName: "guest",
          botId: "bot-bloub",
          botName: "小章鱼",
          scope: "chat",
          createdAt: 1,
        },
        card: v2Card,
        home: { hostId: identity.hostId, signPubKey: identity.signPubKey, boxPubKey: identity.boxPubKey, ownerEpoch: 2, online: true },
      },
    ],
  };
  coordinator.updateShareDirectory(shareDir);
  const peerKey = "share:g-bloub";
  const initialGuest = peerViews.get(peerKey)?.bots[0];
  assert.equal(initialGuest?.shape, "octopus");
  assert.equal(initialGuest?.avatarExpression, "curious");
  assert.equal(initialGuest?.avatarMaterial, "sticker");
  assert.equal(initialGuest?.avatarView, "up");

  // First live sync adds a custom image + updated expression/material.
  coordinator.applySharedDirectory(peerKey, {
    kind: "share.directory.res",
    requestId: "r1",
    seq: 2,
    previewVersion: 1,
    shareVersion: 1,
    panelVersion: 1,
    bot: {
      id: "bot-bloub",
      threadId: "dm:bot-bloub",
      name: "小章鱼",
      color: "#15b8a3",
      shape: "spark",
      avatarExpression: "smile",
      avatarMaterial: "matrix",
      avatarImage: samplePngDataUri,
      ownerEpoch: 2,
    },
  });
  let syncedGuest = peerViews.get(peerKey)?.bots[0];
  assert.equal(syncedGuest?.shape, "spark");
  assert.equal(syncedGuest?.avatarExpression, "smile");
  assert.equal(syncedGuest?.avatarMaterial, "matrix");
  assert.equal(syncedGuest?.avatarImage, samplePngDataUri);

  // Second live sync clears custom image back to Bloub — stale avatarImage must be deleted.
  coordinator.applySharedDirectory(peerKey, {
    kind: "share.directory.res",
    requestId: "r2",
    seq: 3,
    previewVersion: 1,
    shareVersion: 1,
    panelVersion: 1,
    bot: {
      id: "bot-bloub",
      threadId: "dm:bot-bloub",
      name: "小章鱼",
      color: "#15b8a3",
      shape: "spark",
      avatarExpression: "focus",
      avatarMaterial: "flat",
      ownerEpoch: 2,
    },
  });
  syncedGuest = peerViews.get(peerKey)?.bots[0];
  assert.equal(syncedGuest?.avatarExpression, "focus");
  assert.equal(syncedGuest?.avatarMaterial, "flat");
  assert.equal(syncedGuest?.avatarImage, undefined);
  assert.ok(Array.isArray(sentPackets));
});

test("PeerRpc forwarded bot.create persists optional Bloub avatar fields and remains backward compatible", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "deepbot-peer-create-"));
  const app = await openTestApp(dataDir);
  try {
    const sent: ControlPacket[] = [];
    const fakeRelay = {
      sendControlPacket: (_to: string, packet: ControlPacket) => {
        sent.push(packet);
      },
    };
    const executedCommands: Parameters<DeepBotApp["command"]>[0][] = [];
    const rpc = new PeerRpcCoordinator({
      identity: { hostId: "h1", label: "主电脑" } as HostIdentity,
      bridge: {
        executeLocalCommand: async (cmd: Parameters<DeepBotApp["command"]>[0]) => {
          executedCommands.push(cmd);
          const localCmd = cmd.type === "bot.upsert" ? { ...cmd, bot: { ...cmd.bot, migratable: false } } : cmd;
          await app.command(localCmd);
          return { seq: (await app.ledgerSnapshot()).seq };
        },
        readLocalState: async () => {
          const snap = await app.ledgerSnapshot();
          return { snapshot: snap.data, seq: snap.seq };
        },
      },
      relay: () => fakeRelay,
      lastLocalSeq: () => 0,
    } as unknown as ConstructorParameters<typeof PeerRpcCoordinator>[0]);

    // With Bloub fields from updated Android client.
    await rpc.handleForwardedCommand("android-1", {
      kind: "command.fwd",
      requestId: "fwd-1",
      command: {
        type: "bot.create",
        requestId: "req-mobile-bloub",
        name: "手机新建",
        shape: "octopus",
        color: "#905afa",
        avatarExpression: "smile",
        avatarMaterial: "sticker",
      },
    });
    const res1 = sent.pop();
    assert.equal(res1?.kind, "command.res");
    assert.equal(res1?.kind === "command.res" && res1.ok, true);
    const createdId = res1?.kind === "command.res" ? res1.botId : undefined;
    assert.ok(createdId);

    // Without Bloub fields from legacy mobile client.
    await rpc.handleForwardedCommand("android-legacy", {
      kind: "command.fwd",
      requestId: "fwd-2",
      command: {
        type: "bot.create",
        requestId: "req-mobile-legacy",
        name: "旧手机新建",
      },
    });
    const res2 = sent.pop();
    assert.equal(res2?.kind, "command.res");
    assert.equal(res2?.kind === "command.res" && res2.ok, true);
    const legacyId = res2?.kind === "command.res" ? res2.botId : undefined;
    assert.ok(legacyId);

    const snap = (await app.ledgerSnapshot()).data;
    const modernBot = snap.bots.find((b) => b.id === createdId);
    assert.equal(modernBot?.shape, "octopus");
    assert.equal(modernBot?.color, "#905afa");
    assert.equal(modernBot?.avatarExpression, "smile");
    assert.equal(modernBot?.avatarMaterial, "sticker");

    const legacyBot = snap.bots.find((b) => b.id === legacyId);
    assert.equal(legacyBot?.name, "旧手机新建");
    assert.equal(legacyBot?.shape, DEFAULT_BLOUB_SHAPE);
    assert.equal(executedCommands[0]?.type === "bot.upsert" && executedCommands[0].bot.migratable, true);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
