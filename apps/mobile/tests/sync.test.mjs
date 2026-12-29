import { readMobileAppSource } from "./app-source.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";

// Run the real client and draft logic without a native host or a live relay.
const vault = new Map();
const fixture = {
  ns: {
    batch: fn => fn(), computed: fn => fn, Image: {},
    signal: initial => {
      const get = () => initial;
      get.set = value => { initial = value; };
      return get;
    },
    host: { call: async (op, arg) => {
      if (op.startsWith("download.") && fixture.downloadHostCall) return fixture.downloadHostCall(op, arg);
      if (op === "vault.read") return vault.get(arg);
      assert.equal(op, "vault.write");
      const { key, value } = JSON.parse(arg);
      vault.set(key, value);
    } },
  },
  downloadHostCall: null,
  relay: class {
    static latest;
    requests = [];
    sent = [];
    inspects = [];
    downloads = [];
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
    inspectFile(ref) {
      return new Promise((resolve, reject) => this.inspects.push({ ref, resolve, reject }));
    }
    downloadFile(ref, sink, onProgress) {
      let resolve, reject;
      const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
      const entry = { ref, sink, onProgress, resolve, reject, cancelled: false };
      this.downloads.push(entry);
      return {
        promise,
        cancel: () => {
          if (entry.cancelled) return;
          entry.cancelled = true;
          reject(new Error("已取消下载"));
        },
      };
    }
  },
};
const mock = Symbol.for("deepbot-mobile-sync-fixture");
globalThis[mock] = fixture;
const hooks = registerHooks({
  resolve(specifier, ctx, next) {
    const fromClient = ctx.parentURL?.endsWith("/mobile/ui/client.ts");
    const ref = `globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(mock))})]`;
    const source = specifier === "nsh" ? `export const { batch, computed, signal, host, Image } = ${ref}.ns;`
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
const completions = (...ids) => ({ doneWorkCount: ids.length, recentDoneWorkIds: ids.map((id, at) => ({ id, at })) });
const totals = () => {
  const { available, partial, runningTotal, doneTotal, unseenTotal } = m.workOverview();
  return [available, partial, runningTotal, doneTotal, unseenTotal];
};

async function restoreAccount(account = credentials) {
  vault.set("account", JSON.stringify(account));
  vault.set("identities", JSON.stringify({ [JSON.stringify([url, email])]: {} }));
  await m.init();
  return fixture.relay.latest;
}
async function setup(account = credentials) {
  const relay = await restoreAccount(account);
  relay.handlers.directory([pc], []);
  list(relay, [bot("alpha"), bot("beta")], 1, { requestId: relay.requests[0].requestId });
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

test("homepage retains previews until each owner syncs or is confirmed offline", async () => {
  const relay = await setup(), signature = "a".repeat(64);
  const alpha = text => ({ ...bot("alpha"), preview: { text, time: 20 } });
  const row = () => m.homeBots().find(b => b.id === "alpha");
  list(relay, [alpha("上次的摘要")], 2, { syncVersion: 1, signature });
  assert.equal(m.homeConnecting(), false);

  relay.handlers.disconnected("test");
  assert.equal(m.homeConnecting(), true);
  assert.equal(m.homeOwnerOffline(row()), false);
  assert.equal(row().summary, "上次的摘要");
  relay.handlers.directory([pc], []);
  assert.equal(m.homeConnecting(), true);
  assert.equal(m.homeOwnerOffline(row()), false);
  assert.equal(row().summary, "上次的摘要");

  const { requestId } = relay.requests.at(-1);
  list(relay, [alpha("最新摘要")], 3, { requestId, syncVersion: 1, signature: "b".repeat(64) });
  assert.equal(m.homeConnecting(), false);
  assert.equal(row().summary, "最新摘要");
  relay.handlers.directory([{ ...pc, online: false }], []);
  assert.equal(m.homeConnecting(), false);
  assert.equal(m.homeOwnerOffline(row()), true);
  await m.logout();
});

test("cold startup restores only the signed-in account's homepage, then replaces it from the synced PC", async () => {
  const first = await setup();
  list(first, [{ ...bot("alpha"), preview: { text: "保存在首页的摘要", time: 12 } }, bot("retired")], 2);
  await flush();
  const saved = vault.get("home");
  const relay = await restoreAccount();
  assert.deepEqual(m.homeBots().map(b => [b.id, b.summary, b.restored]), [["alpha", "保存在首页的摘要", true], ["retired", "", true]]);
  assert.deepEqual(m.bots(), []);
  assert.equal(m.homeConnecting(), true);
  m.chat(m.homeBots()[0]);
  assert.equal(m.page(), "home");

  relay.handlers.directory([pc], []);
  list(relay, [bot("alpha")], 1, { requestId: "push:startup" });
  assert.equal(m.homeBots()[0].summary, "保存在首页的摘要");
  assert.equal(m.homeConnecting(), true);
  const { requestId } = relay.requests.at(-1);
  list(relay, [bot("alpha")], 2, { requestId, syncVersion: 1, signature: "b".repeat(64) });
  assert.deepEqual(m.homeBots().map(b => [b.id, b.summary, b.restored]), [["alpha", "", undefined]]);
  assert.equal(m.homeConnecting(), false);
  await m.logout();
  assert.equal(vault.get("home"), "null");

  vault.set("home", saved);
  await restoreAccount({ ...credentials, accountId: "other-account" });
  assert.deepEqual(m.homeBots(), []);
  await m.logout();
});

test("unread tracks new Bot replies and clears when their chat is viewed", async () => {
  const relay = await setup();
  const alpha = (lastReplyAt, time = lastReplyAt) => ({
    ...bot("alpha"), pinned: true, lastReplyAt, preview: { text: "latest message", time },
  });
  const beta = { ...bot("existing-history"), pinned: true, lastReplyAt: 10 };
  const unread = () => m.hasUnreadReply(findBot("alpha"));
  list(relay, [alpha(0, 10), beta], 2);
  assert.equal(unread(), false);
  assert.equal(m.hasUnreadReply(findBot(beta.id)), false);

  list(relay, [alpha(20), beta], 3);
  assert.equal(unread(), true);
  m.chat(findBot("alpha"));
  assert.equal(unread(), false);
  const first = request(relay);
  resolve(first, [line(first.command.threadId, "m1", "reply already visible in history", 25)]);
  await flush();
  m.back();
  list(relay, [alpha(25), beta], 4);
  assert.equal(unread(), false);

  m.chat(findBot("alpha"));
  const next = request(relay);
  resolve(next, [line(next.command.threadId, "m1", "reply already visible in history", 25)], { seq: 4 });
  await flush();
  // Staying on ChatScreen: a new live Bot reply must accumulate unread rather than auto-reading.
  delta(relay, next, 5, 1, [line(next.command.threadId, "m2", "visible reply", 30)], { lastReplyAt: 30 });
  assert.equal(unread(), true);
  assert.equal(m.unreadReplyCount(findBot("alpha")), 1);
  // Active user interaction clears unread immediately.
  m.markCurrentChatRead();
  assert.equal(unread(), false);
  m.back();
  list(relay, [alpha(30), beta], 5);
  assert.equal(unread(), false);

  list(relay, [alpha(40), beta], 6);
  assert.equal(unread(), true);
});

test("overview uses live visible directories, preserves the completion baseline and scopes viewed results to the account", async () => {
  const account = { ...credentials, accountId: "work-viewer" };
  const alpha = (fields = {}) => ({ ...bot("alpha"), ...fields });
  const legacy = { ...bot("legacy"), runningWorkCount: 1 };
  const hidden = { ...bot("hidden"), hidden: true, runningWorkCount: 9, ...completions("hidden-work") };
  const offline = { ...pc, hostId: "offline", online: false };
  const signature = "a".repeat(64);
  let relay = await restoreAccount(account);
  assert.equal(m.workOverview().available, false);
  relay.handlers.directory([pc, offline], []);
  list(relay, [alpha(completions("baseline")), legacy, hidden], 1,
    { requestId: relay.requests.at(-1).requestId, syncVersion: 1, signature: "b".repeat(64) });
  assert.deepEqual(totals(), [true, true, 1, 1, 0]);
  list(relay, [alpha({ runningWorkCount: 2, ...completions("baseline", "new", "later") }), legacy, hidden], 2,
    { syncVersion: 1, signature });
  assert.deepEqual(totals(), [true, true, 3, 3, 2]);
  assert.deepEqual(m.workOverview().running.map(row => row.bot.id), ["alpha", "legacy"]);

  m.chat(findBot("alpha"), "done");
  assert.equal(m.page(), "chat");
  assert.deepEqual([...m.unseenWorkResults(findBot("alpha"))], ["new", "later"]);
  m.markWorkResultsSeen(findBot("alpha"), new Set(["new", "other-bot-id"]));
  assert.deepEqual(totals(), [true, true, 3, 3, 1]);
  m.back();
  relay.handlers.disconnected("test");
  assert.deepEqual(totals(), [false, false, 0, 0, 0]);
  relay.handlers.directory([pc, offline], []);
  const { requestId } = relay.requests.at(-1);
  relay.handlers.packet(hostId, { kind: "directory.unchanged", seq: 2, requestId, syncVersion: 1, signature });
  assert.deepEqual(totals(), [true, true, 3, 3, 1]);

  relay = await restoreAccount(account);
  relay.handlers.directory([pc], []);
  list(relay, [alpha(completions("baseline", "new", "later")), { ...legacy, doneWorkCount: 4 }], 3,
    { requestId: relay.requests.at(-1).requestId });
  assert.deepEqual(totals(), [true, false, 1, 3, 1]);
  assert.deepEqual([...m.unseenWorkResults(findBot("alpha"))], ["later"]);
  await m.logout();

  relay = await restoreAccount({ ...account, accountId: "another-work-viewer" });
  relay.handlers.directory([pc], []);
  list(relay, [alpha(completions("baseline", "new", "later"))], 3);
  assert.deepEqual(totals(), [true, false, 0, 3, 0]);
  await m.logout();
});

test("synced seenDoneWorkIds overrides stale local work.seen and syncs mobile seen works back to owner", async () => {
  const account = { ...credentials, accountId: "synced-work-viewer" };
  const workIds = Array.from({ length: 25 }, (_, i) => `w-${String(i + 1).padStart(2, "0")}`);
  // Simulate stale mobile local Vault baseline that only saw w-01 while desktop already saw w-01..w-25.
  vault.set("work.seen:" + JSON.stringify([url, account.accountId]), JSON.stringify({
    [JSON.stringify([hostId, "alpha"])]: { hostId, seen: ["w-01"] },
  }));
  const relay = await restoreAccount(account);
  relay.handlers.directory([pc], []);
  list(relay, [{ ...bot("alpha"), ...completions(...workIds), seenDoneWorkIds: workIds }], 1, { requestId: relay.requests.at(-1).requestId });
  // Previously mobile showed 24 unseen while desktop showed 0; synced seenDoneWorkIds aligns mobile to 0.
  assert.deepEqual(totals(), [true, false, 0, 25, 0]);

  // New work w-26 completes -> mobile shows 1 unseen.
  list(relay, [{ ...bot("alpha"), ...completions(...workIds, "w-26"), seenDoneWorkIds: workIds }], 2);
  assert.deepEqual(totals(), [true, false, 0, 26, 1]);

  // Mobile views w-26 -> immediately drops to 0 and sends bot.read to owner PC.
  m.markWorkResultsSeen(findBot("alpha"), new Set(["w-26"]));
  assert.deepEqual(totals(), [true, false, 0, 26, 0]);
  const readReq = relay.requests.findLast(p => p.command?.type === "bot.read");
  assert.ok(readReq);
  assert.equal(readReq.host, hostId);
  assert.equal(readReq.command.botId, "alpha");
  assert.deepEqual(readReq.command.seenDoneWorkIds, ["w-26"]);

  // Desktop views another new work w-27 and pushes directory -> mobile drops to 0 without opening chat.
  list(relay, [{ ...bot("alpha"), ...completions(...workIds, "w-26", "w-27"), seenDoneWorkIds: [...workIds, "w-26"] }], 3);
  assert.deepEqual(totals(), [true, false, 0, 27, 1]);
  list(relay, [{ ...bot("alpha"), ...completions(...workIds, "w-26", "w-27"), seenDoneWorkIds: [...workIds, "w-26", "w-27"] }], 4);
  assert.deepEqual(totals(), [true, false, 0, 27, 0]);
  await m.logout();
});

test("synced readAt and markedUnread work across mobile restart and send bot.read to owner", async () => {
  const relay = await restoreAccount({ ...credentials, accountId: "synced-read-viewer" });
  relay.handlers.directory([pc], []);
  list(relay, [{ ...bot("alpha"), pinned: false, lastReplyAt: 200, readAt: 100 }], 1, { requestId: relay.requests.at(-1).requestId });
  // On cold startup, synced readAt < lastReplyAt must show unread instead of being swallowed by first-sight seeding.
  assert.equal(m.hasUnreadReply(findBot("alpha")), true);

  // Opening chat clears unread immediately and sends bot.read(readAt: 200, markedUnread: false).
  m.chat(findBot("alpha"));
  assert.equal(m.hasUnreadReply(findBot("alpha")), false);
  const openRead = relay.requests.findLast(p => p.command?.type === "bot.read");
  assert.ok(openRead);
  assert.equal(openRead.command.botId, "alpha");
  assert.equal(openRead.command.readAt, 200);
  assert.equal(openRead.command.markedUnread, false);

  // Live replies arriving while chat is open must NOT auto-read; unread count accumulates until active interaction.
  const hist = request(relay);
  resolve(hist, [line(hist.command.threadId, "m1", "hi", 200)], { seq: 2 });
  await flush();
  const readCountBeforeDelta = relay.requests.filter(p => p.command?.type === "bot.read").length;
  delta(relay, hist, 3, 1, [line(hist.command.threadId, "m2", "next", 300)], { lastReplyAt: 300, unreadCount: 1 });
  assert.equal(relay.requests.filter(p => p.command?.type === "bot.read").length, readCountBeforeDelta);
  assert.equal(m.unreadReplyCount(findBot("alpha")), 1);
  delta(relay, hist, 4, 2, [line(hist.command.threadId, "m3", "next2", 350)], { lastReplyAt: 350, unreadCount: 2 });
  assert.equal(relay.requests.filter(p => p.command?.type === "bot.read").length, readCountBeforeDelta);
  assert.equal(m.unreadReplyCount(findBot("alpha")), 2);

  // Explicit active user interaction clears unread immediately and syncs bot.read to owner.
  m.markCurrentChatRead();
  assert.equal(m.unreadReplyCount(findBot("alpha")), 0);
  const liveRead = relay.requests.findLast(p => p.command?.type === "bot.read");
  assert.equal(liveRead.command.readAt, 350);
  assert.equal(liveRead.command.markedUnread, false);

  // Back on home screen: desktop marks unread -> mobile shows unread; desktop reads -> mobile clears.
  m.back();
  list(relay, [{ ...bot("alpha"), pinned: false, lastReplyAt: 350, readAt: 350, markedUnread: true }], 5);
  assert.equal(m.hasUnreadReply(findBot("alpha")), true);
  list(relay, [{ ...bot("alpha"), pinned: false, lastReplyAt: 350, readAt: 350 }], 6);
  assert.equal(m.hasUnreadReply(findBot("alpha")), false);

  // HomeScreen renders WeChat unread badge and top-left WorkBadge on both pinned and non-pinned bots.
  const source = readMobileAppSource();
  const pinnedStart = source.indexOf("<Each of={pinned()}");
  const othersStart = source.indexOf("<Each of={others()}");
  const pinnedBlock = source.slice(pinnedStart, othersStart);
  const othersBlock = source.slice(othersStart, source.indexOf("</Scroll>", othersStart));
  assert.ok(pinnedBlock.includes("homeWorkCount") && pinnedBlock.includes("WorkBadge"), "HomeScreen pinned bots should render WorkBadge");
  assert.ok(othersBlock.includes("unreadReplyCount") && othersBlock.includes("UnreadBadge"), "HomeScreen non-pinned bot rows should render unread badge");
  assert.ok(othersBlock.includes("homeWorkCount") && othersBlock.includes("WorkBadge"), "HomeScreen non-pinned bot rows should render WorkBadge");
  await m.logout();
});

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

test("a received grant is scoped to one homepage row and revocation drops the open session and pending draft", async () => {
  const relay = await setup();
  const share = {
    grant: { grantId: "share-1", guestAccountId: credentials.accountId, ownerName: "林夏", botId: "alpha", createdAt: 10 },
    card: { botId: "alpha", name: "共享 Alpha", hostLabel: "林夏的电脑" },
    home: { hostId: "owner-pc", ownerEpoch: 5, online: true },
  };
  const peer = "share:" + share.grant.grantId;
  const sharedBot = () => m.bots().find(b => b.hostId === peer);
  const sharedDirectory = (id, seq = 1, fields = completions()) => relay.handlers.packet(peer, { kind: "share.directory.res", seq,
    previewVersion: 1, panelVersion: 1, bot: {
      ...bot(id, 5), color: "#123456", shape: "circle", name: "共享 Alpha", runningWorkCount: 0, ...fields,
    } });
  relay.handlers.shares([share]);
  assert.equal(relay.requests.at(-1).host, peer);
  assert.equal(m.bots().filter(b => b.id === "alpha").length, 2);
  assert.deepEqual(m.hosts().map(h => h.hostId), [hostId]);
  sharedDirectory("private");
  assert.equal(m.canUseBot(sharedBot()), false);
  assert.equal(m.bots().some(b => b.id === "private"), false);
  sharedDirectory("alpha");

  // Reconnecting the ordinary directory doesn't confirm the shared owner's presence.
  relay.handlers.disconnected("test");
  relay.handlers.directory([pc], []);
  list(relay, [bot("alpha"), bot("beta")]);
  assert.equal(m.homeConnecting(), true);
  assert.equal(m.homeOwnerOffline(sharedBot()), false);
  relay.handlers.shares([{ ...share, home: { ...share.home, online: false } }]);
  assert.equal(m.homeConnecting(), false);
  assert.equal(m.homeOwnerOffline(sharedBot()), true);
  relay.handlers.shares([share]);
  sharedDirectory("alpha");
  assert.equal(m.homeOwnerOffline(sharedBot()), false);
  sharedDirectory("alpha", 2, { runningWorkCount: 1, ...completions("shared-work") });
  assert.deepEqual(totals(), [true, false, 1, 1, 1]);
  const opened = sharedBot();
  m.chat(opened, "done");
  assert.equal(m.page(), "detail");
  assert.equal(m.detailWorkList(), "done");
  m.back();
  assert.equal(m.page(), "chat");
  assert.equal(m.detailWorkList(), undefined);
  assert.deepEqual(totals(), [true, false, 1, 1, 1]);
  const history = request(relay);
  assert.equal(history.host, peer);
  assert.equal(history.expectedEpoch, 5);
  resolve(history, [{ ...line("dm:alpha", "owner-line"), author: { kind: "person", id: "me", name: "林夏" } },
    { ...line("dm:alpha", "guest-line"), author: { kind: "person", id: `acct:${credentials.accountId}` } }]);
  await flush();
  assert.deepEqual(m.messages().map(m => [m.mine, m.authorName]), [[false, "林夏"], [true, undefined]]);

  const draft = m.composer();
  draft.setText("未发送的共享草稿");
  const sending = m.submit("send");
  await flush();
  const write = relay.requests.findLast(p => p.command?.type === "message.send");
  assert.equal(write.host, peer);
  assert.equal(JSON.parse(vault.get("home")).bots.some(b => b.hostId === peer), false);
  assert.ok(m.pendingSend(opened));
  m.showDetails();
  m.showFile("共享图片", { kind: "chatImage", messageId: "owner-line", imageId: "image" });
  relay.handlers.shareRevoked(share.grant);
  write.resolve({ kind: "command.res", ok: true });
  await sending;
  await flush();
  assert.equal(m.page(), "home");
  assert.equal(m.previewEntry(), null);
  assert.equal(m.composer(), null);
  assert.equal(m.pending(), null);
  assert.deepEqual(m.messages(), []);
  assert.equal(vault.get("draft.text:" + draft.key), "null");
  assert.equal(vault.get("outbox"), "[]");
  assert.equal(sharedBot(), undefined);
  assert.deepEqual(totals(), [true, false, 0, 0, 0]);
  assert.equal(vault.get("work.seen:" + JSON.stringify([url, credentials.accountId])), "{}");
  m.chat(opened);
  assert.equal(m.page(), "home");
  assert.ok(m.canUseBot(findBot("alpha")));
  await m.logout();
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
  assert.match(readMobileAppSource(),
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

test("home preview update prefetches updated thread while on home so opening chat shows latest message immediately without clearing unread early", async () => {
  const relay = await setup(), signature = "e".repeat(64), digest1 = "1".repeat(64), digest2 = "2".repeat(64);
  const alpha = (text, time, extra = {}) => ({
    ...bot("alpha"),
    preview: { text, time },
    lastReplyAt: time,
    readAt: 100,
    ...extra,
  });
  list(relay, [alpha("旧消息", 100, { readAt: 100 })], 2, { syncVersion: 1, signature });
  m.chat(findBot("alpha"));
  const initialReq = request(relay);
  resolve(initialReq, [line("dm:alpha", "m1", "旧消息", 100)], { seq: 2, mode: "window", windowDigest: digest1 });
  await flush();
  m.back();

  // New reply arrives while on Home: preview updates immediately.
  list(relay, [alpha("最新回复内容", 200, { readAt: 100 })], 3, { syncVersion: 1, signature: "f".repeat(64) });
  assert.equal(m.homeBots().find(b => b.id === "alpha")?.summary, "最新回复内容");
  assert.equal(m.hasUnreadReply(findBot("alpha")), true);

  // Background prefetch fetches the latest window without marking unread as read.
  const prefetch = request(relay);
  assert.notEqual(prefetch, initialReq, "preview advance must trigger a fresh background prefetch");
  assert.equal(prefetch?.command?.threadId, "dm:alpha");
  assert.equal(prefetch?.command?.known, undefined, "stale windowDigest must not be sent after preview advanced");
  resolve(prefetch, [
    line("dm:alpha", "m1", "旧消息", 100),
    line("dm:alpha", "m2", "最新回复内容", 200),
  ], { seq: 3, mode: "window", windowDigest: digest2 });
  await flush();
  assert.equal(m.hasUnreadReply(findBot("alpha")), true, "background prefetch must not clear unread before user opens chat");
  assert.deepEqual(relay.sent.at(-1), { host: hostId, kind: "thread.unwatch", threadId: "dm:alpha" });

  // Tapping into chat immediately renders the latest message consistent with home preview.
  m.chat(findBot("alpha"));
  assert.deepEqual(m.messages().map(msg => msg.text), ["旧消息", "最新回复内容"]);
  assert.equal(m.hasUnreadReply(findBot("alpha")), false);

  // Re-entering still establishes live watch (using fresh digest) and receives subsequent deltas.
  const liveReq = request(relay);
  assert.deepEqual(liveReq.command.known, { digest: digest2 });
  liveReq.resolve({
    kind: "command.res", ok: true, seq: 3,
    event: { type: "message.history.loaded", requestId: liveReq.command.requestId, threadId: "dm:alpha", mode: "unchanged", windowDigest: digest2 },
  });
  await flush();
  delta(relay, liveReq, 4, 1, [line("dm:alpha", "m3", "后续实时消息", 300)], { lastReplyAt: 300 });
  assert.deepEqual(m.messages().map(msg => msg.text), ["旧消息", "最新回复内容", "后续实时消息"]);
  await m.logout();
});

test("fast tap adopts in-flight prefetch without duplicate history request and prioritizes history before bot.read", async () => {
  const relay = await setup(), signature = "a".repeat(64);
  list(relay, [{
    ...bot("alpha"),
    preview: { text: "刚到达的新消息", time: 150 },
    lastReplyAt: 150,
    readAt: 100,
  }], 2, { syncVersion: 1, signature });

  const prefetch = request(relay);
  assert.equal(prefetch?.command?.threadId, "dm:alpha");
  const historyCountBeforeTap = relay.requests.filter(p => p.command?.type === "message.history").length;

  // User taps immediately before prefetch finishes.
  m.chat(findBot("alpha"));
  const historyCountAfterTap = relay.requests.filter(p => p.command?.type === "message.history").length;
  assert.equal(historyCountAfterTap, historyCountBeforeTap, "chat() should adopt matching in-flight prefetch");
  const historyIdx = relay.requests.indexOf(prefetch);
  const readIdx = relay.requests.findIndex(p => p.command?.type === "bot.read");
  assert.ok(readIdx > historyIdx, "message.history must be queued ahead of bot.read");

  resolve(prefetch, [line("dm:alpha", "m1", "刚到达的新消息", 150)], { seq: 2, mode: "window", windowDigest: "3".repeat(64) });
  await flush();
  assert.equal(m.firstScreen(), "ready");
  assert.deepEqual(m.messages().map(msg => msg.text), ["刚到达的新消息"]);
  await m.logout();
});

test("background preview update while viewing another bot does not hijack active watch, then prefetches on return to home", async () => {
  const relay = await setup(), signature = "b".repeat(64), digestA = "4".repeat(64);
  list(relay, [
    { ...bot("alpha"), preview: { text: "alpha旧", time: 100 }, lastReplyAt: 100, readAt: 100 },
    { ...bot("beta"), preview: { text: "beta旧", time: 90 }, lastReplyAt: 90, readAt: 90 },
  ], 2, { syncVersion: 1, signature });
  const initialAlpha = request(relay);
  assert.equal(initialAlpha?.command?.threadId, "dm:alpha");
  resolve(initialAlpha, [line("dm:alpha", "a1", "alpha旧", 100)], { seq: 2, mode: "window", windowDigest: digestA });
  await flush();

  // User opens beta and stays in beta.
  m.chat(findBot("beta"));
  const betaReq = request(relay);
  resolve(betaReq, [line("dm:beta", "b1", "beta旧", 90)], { seq: 2 });
  await flush();
  const countWhileInBeta = relay.requests.filter(p => p.command?.type === "message.history").length;

  // Alpha gets a new message while user is inside beta.
  list(relay, [
    { ...bot("alpha"), preview: { text: "alpha新消息", time: 300 }, lastReplyAt: 300, readAt: 100 },
    { ...bot("beta"), preview: { text: "beta旧", time: 90 }, lastReplyAt: 90, readAt: 90 },
  ], 3, { syncVersion: 1, signature: "c".repeat(64) });
  assert.equal(
    relay.requests.filter(p => p.command?.type === "message.history").length,
    countWhileInBeta,
    "must not prefetch alpha while watching beta on the same host",
  );

  // Returning to home immediately starts prefetching stale alpha without stale digest.
  m.back();
  const alphaPrefetch = request(relay);
  assert.equal(alphaPrefetch?.command?.threadId, "dm:alpha");
  assert.equal(alphaPrefetch?.command?.known, undefined);
  resolve(alphaPrefetch, [
    line("dm:alpha", "a1", "alpha旧", 100),
    line("dm:alpha", "a2", "alpha新消息", 300),
  ], { seq: 3, mode: "window", windowDigest: "5".repeat(64) });
  await flush();

  // Tapping alpha shows the latest message immediately.
  m.chat(findBot("alpha"));
  assert.deepEqual(m.messages().map(msg => msg.text), ["alpha旧", "alpha新消息"]);
  await m.logout();
});

test("open chat self-heals when directory preview advances past loaded messages after a missed delta", async () => {
  const relay = await setup();
  list(relay, [{ ...bot("alpha"), preview: { text: "第一条", time: 100 }, lastReplyAt: 100 }], 2);
  m.chat(findBot("alpha"));
  const first = request(relay);
  resolve(first, [line("dm:alpha", "m1", "第一条", 100)], { seq: 2 });
  await flush();

  // Directory advances to a newer message at seq 4 without a corresponding thread.delta.
  list(relay, [{ ...bot("alpha"), preview: { text: "漏推的新消息", time: 250 }, lastReplyAt: 250 }], 4);
  const resync = request(relay);
  assert.notEqual(resync, first, "open chat should trigger history resync when directory preview is newer");
  resolve(resync, [
    line("dm:alpha", "m1", "第一条", 100),
    line("dm:alpha", "m2", "漏推的新消息", 250),
  ], { seq: 4 });
  await flush();
  assert.deepEqual(m.messages().map(msg => msg.text), ["第一条", "漏推的新消息"]);
  await m.logout();
});

test("warmChat starts history before chat() adopts it, preserves buffered deltas, and skips adopting superseded prefetch", async () => {
  const relay = await setup();
  // Warm an uncached bot with no prior preview (simulating HomeScreen press before measureRect).
  m.warmChat(findBot("alpha"));
  const warmed = request(relay);
  assert.equal(warmed?.command?.threadId, "dm:alpha");
  delta(relay, warmed, 4, 1, [line("dm:alpha", "m2", "预热期间到达的实时消息", 200)], { lastReplyAt: 200 });
  m.chat(findBot("alpha"));
  assert.equal(request(relay), warmed, "chat() adopts the warmChat request");
  resolve(warmed, [line("dm:alpha", "m1", "首条消息", 100)], { seq: 3 });
  await flush();
  assert.deepEqual(m.messages().map(msg => msg.text), ["首条消息", "预热期间到达的实时消息"]);
  m.back();

  // If a newer directory preview arrives while an older prefetch is still in flight, chat() must not adopt the stale prefetch.
  list(relay, [{ ...bot("beta"), preview: { text: "旧预览", time: 100 }, lastReplyAt: 100 }], 5);
  const olderPrefetch = request(relay);
  assert.equal(olderPrefetch?.command?.threadId, "dm:beta");
  list(relay, [{ ...bot("beta"), preview: { text: "更新预览", time: 200 }, lastReplyAt: 200 }], 6);
  m.chat(findBot("beta"));
  const freshReq = request(relay);
  assert.notEqual(freshReq, olderPrefetch, "chat() must issue a fresh history request when preview superseded in-flight prefetch");
  resolve(freshReq, [line("dm:beta", "b1", "更新预览", 200)], { seq: 6 });
  await flush();
  assert.deepEqual(m.messages().map(msg => msg.text), ["更新预览"]);
  await m.logout();
});

test("fileTransferVersion capability syncs across directory.page, directory.unchanged, share.directory.res, and snapshot.sync.res, and openMessageFileLink routes preview vs download modal cleanly", async () => {
  const sig = "f".repeat(64);
  const relay = await setup();
  // Legacy host without fileTransferVersion falls back to showFile().
  list(relay, [bot("alpha")], 2, { previewVersion: 1, syncVersion: 1, signature: sig });
  assert.equal(m.owner(hostId)?.preview, true);
  assert.equal(m.owner(hostId)?.fileTransfer, false);

  m.chat(findBot("alpha"));
  resolve(request(relay), []);
  await flush();
  m.openMessageFileLink("legacy.md", "m1", "k1");
  assert.equal(m.fileLinkDialog(), null);
  assert.equal(m.previewEntry()?.name, "legacy.md");
  assert.equal(m.back(), true);
  assert.equal(m.previewEntry(), null);

  // directory.unchanged carrying fileTransferVersion: 1 upgrades capability without wiping cached directory.
  const syncReq = relay.requests.at(-1);
  relay.handlers.packet(hostId, {
    kind: "directory.unchanged",
    requestId: syncReq?.requestId ?? "",
    seq: 2,
    syncVersion: 1,
    signature: sig,
    fileTransferVersion: 1,
  });
  assert.equal(m.owner(hostId)?.fileTransfer, true);

  // Inspecting a previewable file closes dialog and opens FilePreviewOverlay with inspect metadata.
  m.openMessageFileLink("notes.md", "m1", "k-md");
  assert.equal(m.fileLinkDialog()?.phase, "inspecting");
  const mdInfo = {
    name: "notes.md",
    downloadName: "notes.md",
    entryType: "file",
    previewKind: "text",
    textFormat: "markdown",
    mime: "text/markdown",
    bytes: 42,
    downloadable: true,
  };
  relay.inspects.at(-1).resolve(mdInfo);
  await flush();
  assert.equal(m.fileLinkDialog(), null);
  assert.equal(m.previewEntry()?.name, "notes.md");
  assert.deepEqual(m.previewEntry()?.inspect, mdInfo);

  // downloadCurrentPreview triggers downloadSink -> host.call("download.*") while keeping previewEntry open, and back() closes dialog first.
  const hostOps = [];
  fixture.downloadHostCall = async (op, arg) => {
    hostOps.push([op, arg]);
    if (op === "download.begin") return "dl-1";
    if (op === "download.finish") return JSON.stringify({ savedPath: "Download/DeepBot/notes.md" });
    return true;
  };
  m.downloadCurrentPreview();
  assert.equal(m.fileLinkDialog()?.phase, "downloading");
  const dl1 = relay.downloads.at(-1);
  const sink1 = await dl1.sink({
    kind: "file",
    name: "notes.md",
    mime: "text/markdown",
    bytes: 5,
    originalBytes: 5,
    truncated: false,
    version: "v1",
  });
  const payload = new TextEncoder().encode("hello");
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", payload)), b => b.toString(16).padStart(2, "0")).join("");
  await sink1.append(payload);
  dl1.onProgress(5, 5);
  const savedPath = await sink1.finish(sha);
  assert.equal(savedPath, "Download/DeepBot/notes.md");
  dl1.resolve({ meta: { kind: "file", name: "notes.md", mime: "text/markdown", bytes: 5, originalBytes: 5, truncated: false, version: "v1" }, content: savedPath });
  await flush();
  assert.equal(m.fileLinkDialog()?.phase, "done");
  assert.equal(m.fileLinkDialog()?.savedPath, "Download/DeepBot/notes.md");
  assert.ok(m.previewEntry(), "previewEntry stays open behind completed download dialog");
  assert.deepEqual(hostOps.map(([op]) => op), ["download.begin", "download.append", "download.finish"]);

  // back() closes fileLinkDialog first, then second back() closes previewEntry.
  assert.equal(m.back(), true);
  assert.equal(m.fileLinkDialog(), null);
  assert.ok(m.previewEntry());
  assert.equal(m.back(), true);
  assert.equal(m.previewEntry(), null);

  // Stale inspect response after closeFileLinkDialog() is ignored.
  m.openMessageFileLink("stale.zip", "m1", "k-stale");
  const staleInspect = relay.inspects.at(-1);
  m.closeFileLinkDialog();
  staleInspect.resolve({
    name: "stale.zip", downloadName: "stale.zip", entryType: "file", mime: "application/zip", bytes: 10, downloadable: true,
  });
  await flush();
  assert.equal(m.fileLinkDialog(), null);

  // Inspecting a directory transitions to ready, then downloading & back() cancels download cleanly.
  m.openMessageFileLink("release-dir", "m1", "k-dir");
  relay.inspects.at(-1).resolve({
    name: "release-dir",
    downloadName: "release-dir.zip",
    entryType: "directory",
    mime: "application/zip",
    bytes: 2048,
    fileCount: 3,
    downloadable: true,
  });
  await flush();
  assert.equal(m.fileLinkDialog()?.phase, "ready");
  m.startFileLinkDownload();
  assert.equal(m.fileLinkDialog()?.phase, "downloading");
  const dirDl = relay.downloads.at(-1);
  assert.equal(m.back(), true);
  assert.equal(dirDl.cancelled, true);
  assert.equal(m.fileLinkDialog(), null);

  // Offline owner alert on link click.
  relay.handlers.directory([{ ...pc, online: false }], []);
  m.openMessageFileLink("offline.zip", "m1", "k-off");
  assert.equal(m.alert(), "归属电脑离线");
  assert.equal(m.fileLinkDialog(), null);

  // snapshot.sync.res & share.directory.res propagate fileTransferVersion === 1.
  relay.handlers.directory([pc], []);
  relay.handlers.packet(hostId, {
    kind: "snapshot.sync.res",
    requestId: relay.requests.at(-1)?.requestId ?? "",
    directoryVersion: 2,
    previewVersion: 1,
    fileTransferVersion: 1,
    snapshot: { hostId, hostLabel: "PC", seq: 10, bots: [bot("alpha")], threads: [], messages: [], works: [], assignments: [], attentions: [], artifacts: [], rules: [], routines: [], memories: [], typing: {}, errors: {} },
  });
  assert.equal(m.owner(hostId)?.fileTransfer, true);

  const share = {
    grant: { grantId: "share-ft", guestAccountId: credentials.accountId, ownerName: "林夏", botId: "alpha", createdAt: 10 },
    card: { botId: "alpha", name: "共享 Alpha", hostLabel: "林夏的电脑" },
    home: { hostId: "owner-pc", ownerEpoch: 5, online: true },
  };
  const sharePeer = "share:" + share.grant.grantId;
  relay.handlers.shares([share]);
  relay.handlers.packet(sharePeer, {
    kind: "share.directory.res",
    seq: 1,
    previewVersion: 1,
    panelVersion: 1,
    fileTransferVersion: 1,
    bot: { ...bot("alpha", 5), color: "#123456", shape: "circle", name: "共享 Alpha", runningWorkCount: 0, ...completions() },
  });
  assert.equal(m.owner(sharePeer)?.fileTransfer, true);

  fixture.downloadHostCall = null;
  await m.logout();
});

test("unreadReplyCount projects owner unreadCount, falls back to 1 on markedUnread or older owners, and clears on open", async () => {
  const relay = await setup();
  list(relay, [
    { ...bot("alpha"), readAt: 100, lastReplyAt: 200, unreadCount: 12 },
    { ...bot("beta"), readAt: 100, lastReplyAt: 300, unreadCount: 128 },
    { ...bot("gamma"), readAt: 200, lastReplyAt: 200, markedUnread: true },
    { ...bot("legacy"), readAt: 100, lastReplyAt: 250 },
    { ...bot("clean"), readAt: 200, lastReplyAt: 200 },
  ], 2);

  assert.equal(m.unreadReplyCount(findBot("alpha")), 12);
  assert.equal(m.hasUnreadReply(findBot("alpha")), true);
  assert.equal(m.unreadReplyCount(findBot("beta")), 128);
  assert.equal(m.unreadReplyCount(findBot("gamma")), 1);
  assert.equal(m.unreadReplyCount(findBot("legacy")), 1);
  assert.equal(m.unreadReplyCount(findBot("clean")), 0);
  assert.equal(m.hasUnreadReply(findBot("clean")), false);

  // Opening alpha optimistically clears unread count immediately.
  m.chat(findBot("alpha"));
  assert.equal(m.unreadReplyCount(findBot("alpha")), 0);
  assert.equal(m.hasUnreadReply(findBot("alpha")), false);

  // Staying on alpha: directory updates & live deltas accumulate unread again until user actively interacts or sends.
  const hist = request(relay);
  resolve(hist, [line("dm:alpha", "m0", "old", 200)], { seq: 2 });
  await flush();
  list(relay, [
    { ...bot("alpha"), readAt: 200, lastReplyAt: 200 },
    { ...bot("beta"), readAt: 100, lastReplyAt: 300, unreadCount: 128 },
  ], 3);
  assert.equal(m.unreadReplyCount(findBot("alpha")), 0);

  delta(relay, hist, 4, 1, [line("dm:alpha", "m1", "new-1", 300)], { lastReplyAt: 300, unreadCount: 1 });
  assert.equal(m.unreadReplyCount(findBot("alpha")), 1);
  // Directory push while staying in chat must NOT swallow the unread count.
  list(relay, [
    { ...bot("alpha"), readAt: 200, lastReplyAt: 300, unreadCount: 1 },
    { ...bot("beta"), readAt: 100, lastReplyAt: 300, unreadCount: 128 },
  ], 4);
  assert.equal(m.unreadReplyCount(findBot("alpha")), 1);
  // Leaving without interaction preserves unread badge on HomeScreen.
  m.back();
  assert.equal(m.unreadReplyCount(findBot("alpha")), 1);
  // Re-entering clears unread immediately and syncs bot.read.
  m.chat(findBot("alpha"));
  assert.equal(m.unreadReplyCount(findBot("alpha")), 0);
  assert.equal(relay.requests.findLast(p => p.command?.type === "bot.read")?.command.readAt, 300);

  // ChatScreen wires markCurrentChatRead to chat tap, scroll, input focus/change, and send.
  const chatSource = readMobileAppSource();
  assert.ok(chatSource.includes("onTouchStartCapture={() => m.markCurrentChatRead()}"), "ChatScreen should clear unread on chat/composer touch");
  assert.ok(chatSource.includes("onScrollDragStart={() => { programmaticToEnd = false; m.markCurrentChatRead(); }}"), "ChatScreen should clear unread on scroll drag");
  assert.ok(chatSource.includes("m.markCurrentChatRead()") && chatSource.includes("onFocus={() => { follow = true; toEnd(); m.markCurrentChatRead(); }}"), "ChatScreen should clear unread on input focus");

  m.back();
  await m.logout();
});
