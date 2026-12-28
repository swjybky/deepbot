import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readMobileAppSource } from "./app-source.mjs";

const mobileDir = join(dirname(fileURLToPath(import.meta.url)), "..");

const vault = new Map();
const fixture = {
  ns: {
    batch: (fn) => fn(),
    computed: (fn) => fn,
    Image: {},
    signal: (initial) => {
      const get = () => initial;
      get.set = (value) => {
        initial = value;
      };
      return get;
    },
    host: {
      call: async (op, arg) => {
        if (op === "vault.read") return vault.get(arg);
        assert.equal(op, "vault.write");
        const { key, value } = JSON.parse(arg);
        vault.set(key, value);
      },
    },
  },
  relay: class {
    static latest;
    requests = [];
    sent = [];
    constructor(_account, handlers) {
      this.handlers = handlers;
      this.constructor.latest = this;
    }
    start() {}
    stop() {}
    resetBackoff() {}
    probe() {
      return Promise.resolve(true);
    }
    send(host, packet) {
      this.sent.push({ host, ...packet });
      return Promise.resolve();
    }
    request(host, packet) {
      return new Promise((resolve) => this.requests.push({ host, ...packet, resolve }));
    }
  },
};

const mockKey = Symbol.for("deepbot-mobile-bloub-avatar-fixture");
globalThis[mockKey] = fixture;
const hooks = registerHooks({
  resolve(specifier, ctx, next) {
    const fromClient = ctx.parentURL?.endsWith("/mobile/ui/client.ts");
    const ref = `globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(mockKey))})]`;
    const source =
      specifier === "nsh"
        ? `export const { batch, computed, signal, host, Image } = ${ref}.ns;`
        : fromClient && specifier === "./relay.ts"
          ? `export const DeviceRelay = ${ref}.relay, coordinatorPost = () => async () => ({});`
          : "";
    if (source) return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    if (fromClient && ["./storage", "./preview-store"].includes(specifier)) return next(specifier + ".ts", ctx);
    return next(specifier, ctx);
  },
});

const m = await import("../ui/client.ts");
const storage = await import("../ui/storage.ts");
hooks.deregister();

const url = "http://127.0.0.1:12345";
const email = "mobile-bloub@example.test";
const hostId = "pc-main";
const credentials = { coordinatorUrl: url, email, accountId: "acct-mobile-1", hostId: "phone-1", deviceToken: "tok" };
const accountScope = storage.scope(url, credentials.accountId);
const flush = () => new Promise((resolve) => setImmediate(resolve));

async function signIn() {
  vault.clear();
  vault.set("account", JSON.stringify(credentials));
  vault.set(
    "identities",
    JSON.stringify({
      [JSON.stringify([url, email])]: { hostId: credentials.hostId, label: "Android 手机" },
    }),
  );
  await m.init();
  return fixture.relay.latest;
}

test("mobile personal Bloub avatar persists across app restarts and rejects corrupt vault data", async () => {
  await signIn();
  assert.equal(m.userAvatar(), null);

  const saved = await m.savePersonalAvatar({
    shape: "octopus",
    color: "#905afa",
    expression: "smile",
    material: "sticker",
  });
  assert.equal(saved, true);
  assert.deepEqual(m.userAvatar(), {
    shape: "octopus",
    color: "#905afa",
    expression: "smile",
    material: "sticker",
  });

  // Persisted value survives a cold restart via vault.
  const persisted = await storage.readUserAvatar(accountScope);
  assert.deepEqual(persisted, {
    shape: "octopus",
    color: "#905afa",
    expression: "smile",
    material: "sticker",
  });

  // Corrupt vault entry safely falls back to null.
  vault.set("user.avatar:" + accountScope, JSON.stringify({ shape: "bad-shape", color: "#905afa", expression: "smile", material: "flat" }));
  assert.equal(await storage.readUserAvatar(accountScope), null);

  // Resetting clears stored customization.
  await m.savePersonalAvatar(null);
  assert.equal(m.userAvatar(), null);
  assert.equal(await storage.readUserAvatar(accountScope), null);
});

test("mobile create Bot, edit Bot Bloub avatar, home preview cache, and shared Bot sync preserve Bloub fields", async () => {
  const relay = await signIn();
  relay.handlers.directory([{ hostId, accountId: credentials.accountId, label: "开发电脑", platform: "linux", online: true }], []);
  const dirReq = relay.requests.find((r) => r.kind === "directory.sync.req");
  assert.ok(dirReq);

  // Directory delivers a Bloub bot with full expression/material/view fields.
  relay.handlers.packet(hostId, {
    kind: "directory.page",
    requestId: dirReq.requestId,
    canCreate: true,
    previewVersion: 1,
    panelVersion: 2,
    seq: 1,
    label: "开发电脑",
    bots: [
      {
        id: "bot-alpha",
        threadId: "dm:bot-alpha",
        name: "小波",
        shape: "cloud",
        color: "#1e86fc",
        avatarExpression: "curious",
        avatarMaterial: "sticker",
        avatarView: "up",
        ownerEpoch: 1,
      },
    ],
  });
  await flush();

  // HomePreview cache retains every Bloub field for cold-start rendering.
  const cachedHome = await storage.readHomeDirectory(accountScope);
  assert.equal(cachedHome[0]?.shape, "cloud");
  assert.equal(cachedHome[0]?.avatarExpression, "curious");
  assert.equal(cachedHome[0]?.avatarMaterial, "sticker");
  assert.equal(cachedHome[0]?.avatarView, "up");

  // Create Bot from Android forwards Bloub avatar fields on `bot.create`.
  m.create();
  m.selectedHost.set(hostId);
  m.name.set("手机小团");
  m.createAvatar.set({ shape: "spark", color: "#15b8a3", expression: "smile", material: "matrix" });
  const createPromise = m.submit("create");
  await flush();
  const createFwd = relay.requests.find((r) => r.kind === "command.fwd" && r.command?.type === "bot.create");
  assert.ok(createFwd);
  assert.equal(createFwd.command.name, "手机小团");
  assert.equal(createFwd.command.shape, "spark");
  assert.equal(createFwd.command.color, "#15b8a3");
  assert.equal(createFwd.command.avatarExpression, "smile");
  assert.equal(createFwd.command.avatarMaterial, "matrix");
  createFwd.resolve({ kind: "command.res", requestId: createFwd.requestId, ok: true, seq: 2, botId: "bot-new" });
  await flush();
  const refreshReq = relay.requests.filter((r) => r.kind === "directory.sync.req").at(-1);
  refreshReq?.resolve({ kind: "directory.unchanged", requestId: refreshReq.requestId, seq: 2 });
  await createPromise;

  // Edit existing Bot avatar from Android forwards `bot.upsert` and updates directory + home cache.
  const target = m.bots().find((b) => b.id === "bot-alpha");
  assert.ok(target);
  const editPromise = m.updateBotAvatar(
    target,
    { shape: "ghost", color: "#fb2c3f", expression: "focus", material: "matrix" },
    { clearImage: true },
  );
  await flush();
  const upsertFwd = relay.requests.find((r) => r.kind === "command.fwd" && r.command?.type === "bot.upsert");
  assert.ok(upsertFwd);
  assert.equal(upsertFwd.expectedEpoch, 1);
  assert.equal(upsertFwd.command.bot.shape, "ghost");
  assert.equal(upsertFwd.command.bot.color, "#fb2c3f");
  assert.equal(upsertFwd.command.bot.avatarExpression, "focus");
  assert.equal(upsertFwd.command.bot.avatarMaterial, "matrix");
  assert.equal(upsertFwd.command.bot.avatarImage, null);
  upsertFwd.resolve({ kind: "command.res", requestId: upsertFwd.requestId, ok: true, seq: 3 });
  assert.equal(await editPromise, true);
  const edited = m.bots().find((b) => b.id === "bot-alpha");
  assert.equal(edited?.shape, "ghost");
  assert.equal(edited?.avatarExpression, "focus");
  assert.equal(edited?.avatarMaterial, "matrix");

  // Shared Bot preserves Bloub fields from ShareCard and updates/clears on share.directory.res.
  const sharePeer = "share:g-mobile-bloub";
  relay.handlers.shares([
    {
      grant: {
        grantId: "g-mobile-bloub",
        ownerAccountId: "acct-owner",
        guestAccountId: credentials.accountId,
        ownerName: "林夏",
        guestName: "测试",
        botId: "shared-alpha",
        botName: "共享小章鱼",
        scope: "chat",
        createdAt: 10,
      },
      card: {
        botId: "shared-alpha",
        name: "共享小章鱼",
        shape: "octopus",
        color: "#905afa",
        avatarExpression: "curious",
        avatarMaterial: "sticker",
        avatarView: "side",
        ownerName: "林夏",
        hostLabel: "林夏电脑",
      },
      home: { hostId: "owner-pc", signPubKey: "s", boxPubKey: "b", ownerEpoch: 0, online: true },
    },
  ]);
  let shared = m.bots().find((b) => b.hostId === sharePeer);
  assert.equal(shared?.shape, "octopus");
  assert.equal(shared?.avatarExpression, "curious");
  assert.equal(shared?.avatarMaterial, "sticker");
  assert.equal(shared?.avatarView, "side");

  relay.handlers.packet(sharePeer, {
    kind: "share.directory.res",
    requestId: "r-share-1",
    seq: 5,
    previewVersion: 1,
    shareVersion: 1,
    panelVersion: 1,
    bot: {
      id: "shared-alpha",
      threadId: "dm:shared-alpha",
      name: "共享小章鱼",
      shape: "flower",
      color: "#fe6a10",
      avatarExpression: "smile",
      avatarMaterial: "matrix",
      avatarImage: "data:image/png;base64,abc",
      ownerEpoch: 0,
    },
  });
  shared = m.bots().find((b) => b.hostId === sharePeer);
  assert.equal(shared?.shape, "flower");
  assert.equal(shared?.avatarExpression, "smile");
  assert.equal(shared?.avatarMaterial, "matrix");
  assert.equal(shared?.avatarImage, "data:image/png;base64,abc");

  // Owner clearing custom image removes stale avatarImage on guest mobile too.
  relay.handlers.packet(sharePeer, {
    kind: "share.directory.res",
    requestId: "r-share-2",
    seq: 6,
    previewVersion: 1,
    shareVersion: 1,
    panelVersion: 1,
    bot: {
      id: "shared-alpha",
      threadId: "dm:shared-alpha",
      name: "共享小章鱼",
      shape: "flower",
      color: "#fe6a10",
      avatarExpression: "natural",
      avatarMaterial: "flat",
      ownerEpoch: 0,
    },
  });
  shared = m.bots().find((b) => b.hostId === sharePeer);
  assert.equal(shared?.avatarExpression, "natural");
  assert.equal(shared?.avatarMaterial, "flat");
  assert.equal(shared?.avatarImage, undefined);
});

test("mobile screens expose compact Bloub pickers for Bot create/edit and personal account avatar", () => {
  const appSource = readMobileAppSource(mobileDir);
  assert.match(appSource, /testIdPrefix="mobile-create-avatar"/);
  assert.match(appSource, /testIdPrefix="mobile-edit-avatar"/);
  assert.match(appSource, /testIdPrefix="mobile-user-avatar"/);
  assert.match(appSource, /testID="mobile-user-avatar-save"/);
  assert.match(appSource, /testID="mobile-edit-bot-avatar-save"/);
});
