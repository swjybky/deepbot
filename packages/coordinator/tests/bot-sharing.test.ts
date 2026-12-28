import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { buildBinaryChunkFrame, generateHostKeyPairs, parseBinaryChunkFrame, signAuthChallenge } from "../../agent/src/multihost/crypto.ts";
import { loginDevice, type CoordinatorPost } from "../../agent/src/multihost/device-session.ts";
import { createShareProof, parseShareLink, verifySharePreview } from "../../agent/src/multihost/share-link.ts";
import type { AccountCredentials, BulkFrameHeader, HostIdentity, RelaySharePreview } from "../../agent/src/multihost/types.ts";
import { CoordinatorServer } from "../src/server.ts";

const password = "sharing-unit-example-only";

function host(label: string): HostIdentity {
  return { version: 1, hostId: label, deviceId: label, label, platform: "linux", createdAt: 1, ...generateHostKeyPairs() };
}

async function request(url: string, path: string, body?: object, session?: AccountCredentials) {
  const response = await fetch(url + path, {
    method: body ? "POST" : "GET", headers: { ...(body ? { "content-type": "application/json" } : {}),
      ...(session ? { authorization: `Bearer ${session.deviceToken}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

async function login(server: CoordinatorServer, username: string, identity: HostIdentity, upgraded = true) {
  const email = `${username}@example.test`;
  const post: CoordinatorPost = async (path, body, token) => {
    const response = await request(server.baseUrl, path, body, token ? { deviceToken: token } as AccountCredentials : undefined);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const session = await loginDevice(identity, { coordinatorUrl: server.baseUrl, email, password }, post, c => signAuthChallenge(c, identity.signPrivKey));
  if (upgraded) assert.equal((await request(server.baseUrl, "/api/v1/ws-ticket", { lane: "control", shareVersion: 1 }, session)).status, 200);
  return session;
}

async function socket(server: CoordinatorServer, session: AccountCredentials, lane: "control" | "bulk") {
  const { body } = await request(server.baseUrl, "/api/v1/ws-ticket", { lane, shareVersion: 1 }, session);
  const ws = new WebSocket(server.baseUrl.replace("http:", "ws:") + `/ws/v1/${lane}?ticket=${body.ticket}`);
  ws.binaryType = "arraybuffer";
  const events: any[] = [];
  ws.addEventListener("message", event => events.push(typeof event.data === "string" ? JSON.parse(event.data) : Buffer.from(event.data)));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("fixture socket failed")), { once: true });
  });
  return { ws, events };
}

async function eventually<T>(read: () => T | undefined): Promise<T> {
  for (let i = 0; i < 100; i++) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail("fixture event timeout");
}

test("Bot sharing coordinator gates old devices and single-account mode", async t => {
  const server = new CoordinatorServer({ dbPath: ":memory:" });
  t.after(() => server.close());
  await server.start();
  server.auth.provisionAccount("owner@example.test", password);
  const session = await login(server, "owner", host("single-owner"));
  for (const action of ["create", "inspect", "redeem", "revoke", "list"]) {
    const response = await request(server.baseUrl, `/api/v1/shares/${action}`, action === "list" ? undefined : {}, session);
    assert.equal(response.status, 403);
    assert.equal(response.body.code, "SINGLE_ACCOUNT_MODE");
    assert.match(response.body.message, /--single-account 0/);
  }
});

test("Bot sharing coordinator consumes invites once, scopes both relay lanes and discloses only share metadata", async t => {
  const server = new CoordinatorServer({ dbPath: ":memory:", singleAccount: false });
  t.after(() => server.close());
  await server.start();
  for (const name of ["owner", "guest", "other"]) server.auth.provisionAccount(`${name}@example.test`, password);
  const ownerHost = host("home-owner"), oldHost = host("旧版手机"), guestHost = host("guest-private-device"), otherHost = host("competing-guest");
  const owner = await login(server, "owner", ownerHost), old = await login(server, "owner", oldHost, false);
  const guest = await login(server, "guest", guestHost, false), other = await login(server, "other", otherHost);
  const card = { botId: "shared-bot", name: "小器", color: "#8844CC", shape: "flower", ownerName: "owner", hostLabel: ownerHost.label };
  const proof = () => createShareProof(card, 0, owner, ownerHost);
  const action = (type: string, session: AccountCredentials, data?: object) => request(server.baseUrl, `/api/v1/shares/${type}`, data, session);
  const blocked = await action("create", owner, proof().body);
  assert.equal(blocked.body.code, "SHARE_OWNER_UPDATE_REQUIRED");
  assert.deepEqual(blocked.body.deviceNames, [oldHost.label]);
  await request(server.baseUrl, "/api/v1/ws-ticket", { lane: "control", shareVersion: 1 }, old);
  const create = async () => {
    const { body, secret, hostKeyFp } = proof();
    const result = await action("create", owner, body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const { inviteId, expiresAt } = result.body;
    assert.ok(expiresAt - Date.now() > 295_000 && expiresAt - Date.now() <= 300_000);
    assert.equal((server.db.sqlite.prepare("SELECT secret_hash FROM bot_share_invites WHERE invite_id = ?").get(inviteId))?.secret_hash, body.secretHash);
    return { inviteId, secret, hostKeyFp } as { inviteId: string; secret: string; hostKeyFp: string };
  };

  const obsolete = await create(), invite = await create();
  assert.equal((await action("inspect", guest, obsolete)).body.code, "SHARE_INVITE_INVALID");
  assert.equal((await action("redeem", owner, invite)).body.code, "SHARE_SELF");
  assert.equal((await action("redeem", guest, invite)).body.code, "SHARE_GUEST_UPDATE_REQUIRED");
  const inspection = await action("inspect", guest, invite);
  assert.equal(inspection.status, 200);
  const preview = inspection.body.preview as RelaySharePreview;
  const link = `deepbot://share/${invite.inviteId}#${invite.secret}.${invite.hostKeyFp}`;
  verifySharePreview(preview, parseShareLink(link, server.baseUrl));
  assert.throws(() => parseShareLink(link, "https://another.example.test"), { code: "SHARE_OTHER_COORDINATOR" });
  const fake = { ...preview, home: { ...preview.home, boxPubKey: otherHost.boxPubKey } };
  assert.throws(() => verifySharePreview(fake, parseShareLink(link, server.baseUrl)), { code: "SHARE_HOST_KEY_MISMATCH" });
  const fakeSigner = { ...preview, home: { ...preview.home, signPubKey: otherHost.signPubKey } };
  assert.throws(() => verifySharePreview(fakeSigner, parseShareLink(link, server.baseUrl)), { code: "SHARE_HOST_KEY_MISMATCH" });
  const ownerControl = await socket(server, owner, "control"), guestControl = await socket(server, guest, "control");
  const otherControl = await socket(server, other, "control");
  const results = await Promise.all([action("redeem", guest, invite), action("redeem", other, invite)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
  const winner = results[0]!.status === 200 ? guest : other, winnerControl = winner === guest ? guestControl : otherControl;
  const grant = results.find(x => x.status === 200)!.body.grant;
  const ownerView = await eventually(() => ownerControl.events.find(e => e.type === "share.directory" && e.owned.length));
  const guestView = await eventually(() => winnerControl.events.find(e => e.type === "share.directory" && e.received.length));
  assert.deepEqual(guestView.owned, []);
  assert.deepEqual(ownerView.received, []);
  assert.deepEqual(Object.keys(ownerView.owned[0].devices[0]).sort(), ["boxPubKey", "hostId", "signPubKey"]);
  assert.equal(guestView.received[0].card.botId, card.botId);
  assert.deepEqual(Object.keys(guestView.received[0].home).sort(), ["boxPubKey", "hostId", "online", "ownerEpoch", "signPubKey"]);
  assert.ok(!JSON.stringify(guestView).includes(oldHost.label));
  assert.equal((await action("list", winner)).body.received[0].grantId, grant.grantId);

  const followUp = await create();
  const existing = await action("redeem", winner, followUp);
  assert.equal(existing.body.existing, true);
  assert.equal(existing.body.grant.grantId, grant.grantId);

  const frame = { type: "relay", grantId: grant.grantId, fromAccountId: owner.accountId, fromHostId: winner.hostId,
    toHostId: owner.hostId, envelope: { grantId: grant.grantId, accountId: winner.accountId, ciphertext: "opaque" }, requestId: "before" };
  winnerControl.ws.send(JSON.stringify(frame));
  const delivered = await eventually(() => ownerControl.events.find(e => e.type === "relay"));
  assert.equal(delivered.fromAccountId, winner.accountId);
  assert.equal(delivered.grantId, grant.grantId);
  const ownerBulk = await socket(server, owner, "bulk"), winnerBulk = await socket(server, winner, "bulk");
  const bulk = buildBinaryChunkFrame({ kind: "relay.bulk", fromHostId: owner.hostId, toHostId: winner.hostId,
    accountId: owner.accountId, grantId: grant.grantId, fromAccountId: winner.accountId, channel: "image", streamId: "fixture-image" } as BulkFrameHeader, Buffer.from([3, 7]));
  ownerBulk.ws.send(bulk);
  const relayed = parseBinaryChunkFrame(await eventually(() => winnerBulk.events.find(Buffer.isBuffer)));
  assert.equal(relayed.header.fromAccountId, owner.accountId);
  assert.deepEqual(relayed.ciphertext, Buffer.from([3, 7]));

  const revoked = await action("revoke", winner, { grantId: grant.grantId });
  assert.equal(revoked.body.grant.revokedBy, "guest");
  await eventually(() => ownerControl.events.find(e => e.type === "share.revoked"));
  winnerControl.ws.send(JSON.stringify({ ...frame, requestId: "after" }));
  ownerBulk.ws.send(bulk);
  assert.equal((await eventually(() => winnerControl.events.find(e => e.type === "relay.error" && e.requestId === "after"))).code, "SHARE_UNAVAILABLE");
  assert.equal((await eventually(() => ownerControl.events.find(e => e.type === "bulk.error" && e.streamId === "fixture-image"))).code, "SHARE_UNAVAILABLE");
  assert.equal(ownerControl.events.filter(e => e.type === "relay").length, 1);
  assert.equal(winnerBulk.events.filter(Buffer.isBuffer).length, 1);
  const reimport = await action("redeem", winner, await create());
  assert.notEqual(reimport.body.grant.grantId, grant.grantId);
  const toCancel = await create();
  await action("bot-deleted", owner, { botId: card.botId, ownerEpoch: 0 });
  assert.equal((await eventually(() => winnerControl.events.find(e => e.type === "share.revoked" && e.grant.grantId === reimport.body.grant.grantId))).grant.revokedBy, "bot_deleted");
  assert.equal((await action("inspect", guest, toCancel)).body.code, "SHARE_INVITE_INVALID");

  const failures = await create();
  for (let i = 0; i < 5; i++) assert.equal((await action("inspect", other, { ...failures, secret: randomBytes(32).toString("base64url") })).body.code, "SHARE_INVITE_INVALID");
  assert.equal((await action("inspect", guest, failures)).body.code, "SHARE_INVITE_INVALID");
  const expired = await create();
  server.db.sqlite.prepare("UPDATE bot_share_invites SET expires_at = ? WHERE invite_id = ?").run(Date.now(), expired.inviteId);
  assert.equal((await action("inspect", guest, expired)).body.code, "SHARE_INVITE_EXPIRED");
  const throttled = await create();
  let inspectionCode: string | undefined;
  for (let attempt = 0; attempt <= 30; attempt++) {
    const response = await action("inspect", guest, throttled);
    inspectionCode = response.body.code;
    if (response.status === 429) break;
    assert.equal(response.status, 200);
  }
  assert.equal(inspectionCode, "SHARE_RATE_LIMIT");
});

test("Bot sharing coordinator preserves Bloub ShareCard fields, rejects invalid enums, and stays v1-compatible", async t => {
  const server = new CoordinatorServer({ dbPath: ":memory:", singleAccount: false });
  t.after(() => server.close());
  await server.start();
  for (const name of ["owner", "guest"]) server.auth.provisionAccount(`${name}@example.test`, password);
  const ownerHost = host("bloub-owner"), guestHost = host("bloub-guest");
  const owner = await login(server, "owner", ownerHost), guest = await login(server, "guest", guestHost);
  const action = (type: string, session: AccountCredentials, data?: object) => request(server.baseUrl, `/api/v1/shares/${type}`, data, session);

  const bloubCard = {
    botId: "bloub-shared-bot",
    name: "星云章鱼",
    shape: "octopus",
    color: "#905afa",
    avatarExpression: "curious" as const,
    avatarMaterial: "sticker" as const,
    avatarView: "up" as const,
    ownerName: "owner",
    hostLabel: ownerHost.label,
  };
  const proof = createShareProof(bloubCard, 0, owner, ownerHost);
  const created = await action("create", owner, proof.body);
  assert.equal(created.status, 200, JSON.stringify(created.body));

  const badEnum = await action("create", owner, {
    ...proof.body,
    card: { ...bloubCard, avatarMaterial: "invalid-material" },
  });
  assert.equal(badEnum.status, 400);
  assert.equal(badEnum.body.code, "SHARE_CARD_INVALID");

  const inspected = await action("inspect", guest, { inviteId: created.body.inviteId, secret: proof.secret });
  assert.equal(inspected.status, 200);
  const preview = inspected.body.preview as RelaySharePreview;
  assert.equal(preview.card.shape, "octopus");
  assert.equal(preview.card.color, "#905afa");
  assert.equal(preview.card.avatarExpression, "curious");
  assert.equal(preview.card.avatarMaterial, "sticker");
  assert.equal(preview.card.avatarView, "up");
  const link = `deepbot://share/${created.body.inviteId}#${proof.secret}.${proof.hostKeyFp}`;
  verifySharePreview(preview, parseShareLink(link, server.baseUrl));

  const guestControl = await socket(server, guest, "control");
  t.after(() => guestControl.ws.close());
  const redeemed = await action("redeem", guest, { inviteId: created.body.inviteId, secret: proof.secret, hostKeyFp: proof.hostKeyFp });
  assert.equal(redeemed.status, 200);
  const guestDir = await eventually(() => guestControl.events.find(e => e.type === "share.directory" && e.received.length));
  assert.equal(guestDir.received[0].card.shape, "octopus");
  assert.equal(guestDir.received[0].card.avatarExpression, "curious");
  assert.equal(guestDir.received[0].card.avatarMaterial, "sticker");
  assert.equal(guestDir.received[0].card.avatarView, "up");
});
