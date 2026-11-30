import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// Run the real client and draft logic without a native host or a live relay.
const vault = new Map();
const fixture = {
  ns: {
    batch: fn => fn(), Image: {},
    signal: initial => {
      const get = () => initial;
      get.set = value => { initial = value; };
      return get;
    },
    host: { call: async (op, arg) => {
      if (op === "vault.read") return vault.get(arg);
      assert.equal(op, "vault.write");
      const { key, value } = JSON.parse(arg);
      vault.set(key, value);
    } },
  },
  relay: class {
    static latest;
    requests = [];
    sent = [];
    stops = 0;
    probes = 0;
    resets = 0;
    constructor(_account, handlers) { this.handlers = handlers; this.constructor.latest = this; }
    start() {}
    stop() { ++this.stops; this.handlers.disconnected("连接已断开"); }
    resetBackoff() { ++this.resets; }
    probe() { ++this.probes; return Promise.resolve(true); }
    send(host, packet) { this.sent.push({ host, ...packet }); return Promise.resolve(); }
    request(host, packet) {
      return new Promise(resolve => this.requests.push({ host, ...packet, resolve }));
    }
  },
};
const mock = Symbol.for("deepbot-mobile-sync-fixture");
globalThis[mock] = fixture;
const hooks = registerHooks({
  resolve(specifier, ctx, next) {
    const fromClient = ctx.parentURL?.endsWith("/mobile/ui/client.ts");
    const ref = `globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(mock))})]`;
    const source = specifier === "nsh" ? `export const { batch, signal, host, Image } = ${ref}.ns;`
      : fromClient && specifier === "./relay.ts" ? `export const DeviceRelay = ${ref}.relay, coordinatorPost = () => async () => ({});` : "";
    if (source) return { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true };
    if (fromClient && ["./storage", "./preview-store"].includes(specifier)) return next(specifier + ".ts", ctx);
    return next(specifier, ctx);
  },
});
const m = await import("../ui/client.ts");
const { ThreadCache } = await import("../ui/thread-cache.ts");
hooks.deregister();

const url = "http://127.0.0.1:12345", email = "test@example.test", hostId = "pc";
const credentials = { coordinatorUrl: url, email, accountId: "account-1", hostId: "phone", deviceToken: "test" };
const pc = { hostId, accountId: credentials.accountId, online: true };
const bot = (id, ownerEpoch = 0) => ({ id, threadId: "dm:" + id, ownerEpoch, name: id });
const findBot = id => m.bots().find(b => b.id === id);
const line = (threadId, id, text = id, createdAt = 1) => ({ threadId, id, text, author: { kind: "bot" }, kind: "text", createdAt });
const flush = () => new Promise(resolve => setImmediate(resolve));

async function setup(account = credentials) {
  vault.set("account", JSON.stringify(account));
  vault.set("identities", JSON.stringify({ [JSON.stringify([url, email])]: {} }));
  await m.init();
  const relay = fixture.relay.latest;
  relay.handlers.directory([pc], []);
  list(relay, [bot("alpha"), bot("beta")]);
  return relay;
}
function list(relay, bots, seq = 1, fields = {}) {
  relay.handlers.packet(hostId, { kind: "directory.page", seq, bots, ...fields });
}
const request = relay => relay.requests.findLast(p => p.command?.type === "message.history");
function resolve(req, messages, { seq = 3, nextCursor, ...fields } = {}) {
  const { threadId, requestId } = req.command;
  req.resolve({ kind: "command.res", ok: true, seq, event: {
    type: "message.history.loaded", requestId, threadId, messages, hasMore: Boolean(nextCursor), nextCursor, ...fields,
  } });
}
function delta(relay, req, seq, ordinal, messages, fields = {}) {
  relay.handlers.packet(hostId, { kind: "event.push", fromHostId: hostId, seq,
    stream: { requestId: req.command.requestId, ordinal, ownerEpoch: req.expectedEpoch },
    event: { type: "thread.delta", threadId: req.command.threadId, messages, typing: false, ...fields },
  });
}

test("idle thread cache is LRU bounded and expires after five minutes", t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const cache = new ThreadCache();
  const row = id => ({ draft: { key: String(id) } });
  for (let i = 0; i < 8; i++) cache.retain(row(i));
  cache.retain(cache.take("0"));
  cache.retain(row(8));
  assert.equal(cache.take("1"), undefined);
  cache.retain(cache.take("0"));
  now = 5 * 60_000;
  assert.equal(cache.take("0"), undefined);
});

test("returning to the same Bot displays the cached window, older cursor, scroll anchor and draft before legacy sync", async () => {
  const relay = await setup();
  m.chat(findBot("alpha"));
  assert.equal(m.firstScreen(), "loading");
  resolve(request(relay), [line("dm:alpha", "m2", "new", 2)], { nextCursor: "m2" });
  await flush();
  void m.history(true);
  resolve(request(relay), [line("dm:alpha", "m1")], { nextCursor: "m1" });
  await flush();
  const draft = m.composer(), anchor = { firstId: "message:m1", offset: 84, follow: false };
  m.saveChatScroll(draft.key, anchor);
  m.back();
  assert.deepEqual(relay.sent.at(-1), { host: hostId, kind: "thread.unwatch", threadId: "dm:alpha" });
  assert.equal(m.messages().length, 2);
  m.chat(findBot("alpha"));
  assert.equal(m.firstScreen(), "cached");
  assert.equal(m.composer(), draft);
  assert.equal(m.chatScroll(), anchor);
  assert.equal(m.cursor(), "m1");
  assert.deepEqual(m.messages().map(m => m.id), ["m1", "m2"]);
  resolve(request(relay), [line("dm:alpha", "m2", "updated", 2)], { nextCursor: "m2" });
  await flush();
  assert.equal(m.firstScreen(), "ready");
  assert.equal(m.cursor(), "m1");
  assert.deepEqual(m.messages().map(m => m.text), ["m1", "updated"]);
  await m.logout();
});

test("cold empty chat is still loading until the authoritative response and App uses the loading copy", async () => {
  const relay = await setup();
  m.chat(findBot("alpha"));
  assert.equal(m.firstScreen(), "loading");
  assert.equal(m.messages().length, 0);
  assert.match(readFileSync(new URL("../App.tsx", import.meta.url), "utf8"),
    /m\.firstScreen\(\) === "loading" \|\| m\.firstScreen\(\) === "ready"[^\n]+m\.firstScreen\(\) === "loading" \? "正在读取会话…" : "还没有消息，发一条开始吧"/);
  resolve(request(relay), []);
  await flush();
  assert.equal(m.firstScreen(), "ready");
  assert.equal(m.messages().length, 0);
  m.back();
  m.chat(findBot("alpha"));
  assert.equal(m.firstScreen(), "cached");
  await m.logout();
});

test("history handoff drops buffered and late old pushes, applies newer pushes in ordinal order, and resyncs gaps", async () => {
  const relay = await setup();
  m.chat(findBot("alpha"));
  const req = request(relay), thread = "dm:alpha";
  delta(relay, req, 2, 1, [line(thread, "m1", "stale-1")]);
  delta(relay, req, 3, 2, [line(thread, "m1", "stale-2")], { typing: true });
  delta(relay, req, 4, 3, [line(thread, "m2", "new-1", 2)], { typing: true });
  delta(relay, req, 4, 4, [line(thread, "m2", "new-2", 2)]);
  assert.equal(m.messages().length, 0);
  resolve(req, [line(thread, "m1", "window")]);
  await flush();
  delta(relay, req, 3, 5, [line(thread, "m1", "late stale")]);
  assert.deepEqual(m.messages().map(m => m.text), ["window", "new-2"]);
  assert.equal(m.progress().typing, false);
  delta(relay, req, 5, 7, []);
  assert.notEqual(request(relay), req);
  assert.equal(relay.requests.filter(p => p.kind === "directory.sync.req").length, 1);
  await m.logout();
});

test("negotiated re-entry uses the owner's digest; unchanged retains identity and a delta invalidates it", async () => {
  const relay = await setup(), digest = "d".repeat(64), signature = "c".repeat(64);
  assert.equal(relay.requests[0].syncVersion, 1);
  list(relay, [bot("alpha"), bot("beta")], 2, { syncVersion: 1, signature });
  m.chat(findBot("alpha"));
  const opening = request(relay);
  assert.equal(opening.command.known, undefined);
  resolve(opening, [line("dm:alpha", "m1")], { mode: "window", windowDigest: digest, nextCursor: "m1" });
  await flush();
  const content = m.messages();
  m.back();
  m.chat(findBot("alpha"));
  const reentry = request(relay);
  assert.deepEqual(reentry.command.known, { digest });
  reentry.resolve({ kind: "command.res", ok: true, seq: 3, event: {
    type: "message.history.loaded", requestId: reentry.command.requestId, threadId: "dm:alpha",
    mode: "unchanged", windowDigest: digest, typing: true, chatActivity: "thinking", error: "run error",
  } });
  await flush();
  assert.equal(m.messages(), content);
  assert.equal(m.cursor(), "m1");
  assert.equal(m.progress().activity, "thinking");
  assert.equal(m.threadError(), "run error");
  relay.handlers.disconnected("test");
  relay.handlers.directory([pc], []);
  const reconnect = relay.requests.findLast(r => r.kind === "directory.sync.req");
  assert.deepEqual(reconnect.known, { signature });
  list(relay, [bot("alpha")], 1, { requestId: "push:owner-boot" });
  assert.equal(m.owner(hostId).available, false, "unsolicited legacy boot push does not complete negotiation");
  relay.handlers.packet(hostId, { kind: "directory.unchanged", requestId: reconnect.requestId, seq: 1, syncVersion: 1, signature });
  const resumed = request(relay);
  assert.notEqual(resumed, reentry);
  assert.deepEqual(resumed.command.known, { digest });
  resolve(resumed, [line("dm:alpha", "m1")], { mode: "window", windowDigest: digest });
  await flush();
  delta(relay, resumed, 4, 1, []); // Even a run-only delta drops the digest in v1.
  m.back();
  m.chat(findBot("alpha"));
  assert.equal(request(relay).command.known, undefined);
  await m.logout();
});

test("a short background pauses no relay, probes once and performs only a history sync on return", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const relay = await setup(), signature = "a".repeat(64), digest = "b".repeat(64);
  list(relay, [bot("alpha")], 2, { syncVersion: 1, signature });
  m.chat(findBot("alpha"));
  resolve(request(relay), [line("dm:alpha", "m1")], { mode: "window", windowDigest: digest });
  await flush();
  const before = relay.requests.length;
  m.setActive(false);
  t.mock.timers.tick(10_000);
  assert.equal(relay.stops, 0);
  m.setActive(true);
  m.setActive(true);
  await flush();
  assert.equal(relay.stops, 0);
  assert.equal(relay.probes, 1);
  assert.equal(relay.resets, 1);
  assert.equal(relay.requests.length, before + 1);
  assert.deepEqual(request(relay).command.known, { digest });
  t.mock.timers.tick(60_000);
  assert.equal(relay.stops, 0, "returning cancels the background stop");
  m.networkChanged();
  assert.equal(relay.resets, 2);
  m.setActive(false);
  t.mock.timers.tick(59_999);
  assert.equal(relay.stops, 0);
  t.mock.timers.tick(1);
  assert.equal(relay.stops, 1);
  assert.equal(m.messages().length, 1);
  m.setActive(true);
  await flush();
  assert.equal(relay.probes, 1, "the stopped relay uses its normal reconnect path");
  await m.logout();
});

test("epoch change, credential replacement, and revocation discard view and draft instances", async () => {
  let relay = await setup();
  m.chat(findBot("alpha"));
  const original = m.composer();
  resolve(request(relay), [line("dm:alpha", "m1")]);
  await flush();
  m.back();
  list(relay, [bot("alpha", 1)], 2);
  m.chat(findBot("alpha"));
  assert.equal(m.firstScreen(), "loading");
  assert.notEqual(m.composer(), original);
  assert.equal(request(relay).expectedEpoch, 1);
  list(relay, [bot("alpha")], 3);
  assert.notEqual(m.composer(), original, "the now-invalid original epoch must not come back on rollback");
  const before = m.composer();
  resolve(request(relay), [line("dm:alpha", "m2")]);
  await flush();
  m.back();
  relay = await setup({ ...credentials, deviceToken: "replacement" });
  m.chat(findBot("alpha"));
  assert.equal(m.firstScreen(), "loading");
  assert.notEqual(m.composer(), before);
  resolve(request(relay), [line("dm:alpha", "m2")]);
  await flush();
  m.back();
  relay.handlers.revoked();
  assert.equal(m.page(), "login");
  assert.deepEqual(m.messages(), []);
  await setup();
  m.chat(findBot("alpha"));
  assert.equal(m.firstScreen(), "loading");
  await m.logout();
});
