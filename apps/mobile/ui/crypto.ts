import type { webcrypto } from "@nsh/llrt-types/crypto";
import type { AccountCredentials, BulkFrameHeader, ControlPacket, DeviceDirectoryEntry, EncryptedEnvelope, HostIdentity, ShareDeviceKey } from "../../../packages/agent/src/multihost/types.ts";
import { base64, unbase64 as bin, bulkPurpose, envelopeAad, envelopeKeyInfo, ReplayGuard, type EnvelopeHeader } from "../../../packages/agent/src/multihost/control-wire.ts";
import { challengeMessage, type AuthChallengeTranscript } from "../../../packages/agent/src/multihost/device-session.ts";

export type Session = { credentials: AccountCredentials; identity: HostIdentity };
export type RelayPeer = ShareDeviceKey & Pick<DeviceDirectoryEntry, "accountId" | "online"> & { grantId?: string };
const utf8 = new TextEncoder();
const textDecoder = new TextDecoder();
const b64 = (bytes: ArrayBuffer | Uint8Array) => base64(new Uint8Array(bytes));
const KEY_CACHE_LIMIT = 64;
const importedKeyCache = new Map<string, Promise<webcrypto.CryptoKey>>();

function cachedImportKey(
  cacheKey: string,
  format: "spki" | "pkcs8",
  rawBase64: string,
  algorithm: "Ed25519" | { name: "X25519" },
  usages: ("sign" | "verify" | "deriveBits")[],
): Promise<webcrypto.CryptoKey> {
  const hit = importedKeyCache.get(cacheKey);
  if (hit) return hit;
  const promise = crypto.subtle.importKey(format, bin(rawBase64), algorithm, false, usages).catch((err) => {
    importedKeyCache.delete(cacheKey);
    throw err;
  });
  if (importedKeyCache.size >= KEY_CACHE_LIMIT) {
    importedKeyCache.delete(importedKeyCache.keys().next().value!);
  }
  importedKeyCache.set(cacheKey, promise);
  return promise;
}
function join(...parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
}
const hash = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
async function keyPair(name: "Ed25519" | "X25519") {
  return await crypto.subtle.generateKey({ name }, true, name === "Ed25519" ? ["sign", "verify"] : ["deriveBits"]) as webcrypto.CryptoKeyPair;
}
export async function deviceIdentity(label: string): Promise<HostIdentity> {
  const ed = await keyPair("Ed25519"), box = await keyPair("X25519");
  const pub = await crypto.subtle.exportKey("spki", ed.publicKey);
  const fingerprint = Array.from((await hash(new Uint8Array(pub))).slice(0, 8), n => n.toString(16).padStart(2, "0")).join("");
  return { version: 1, hostId: "host-" + crypto.randomUUID(), deviceId: "dev-" + crypto.randomUUID(), label, platform: "android",
    signPubKey: b64(pub), signPrivKey: b64(await crypto.subtle.exportKey("pkcs8", ed.privateKey)),
    boxPubKey: b64(await crypto.subtle.exportKey("spki", box.publicKey)), boxPrivKey: b64(await crypto.subtle.exportKey("pkcs8", box.privateKey)),
    pubKeyFingerprint: fingerprint, createdAt: Date.now() };
}
export async function signChallenge(identity: HostIdentity, challenge: AuthChallengeTranscript) {
  const key = await cachedImportKey(`ed-priv:${identity.signPrivKey}`, "pkcs8", identity.signPrivKey, "Ed25519", ["sign"]);
  return b64(await crypto.subtle.sign("Ed25519", key, utf8.encode(challengeMessage(challenge))));
}
async function aesWithKey(h: EnvelopeHeader, privateKey: webcrypto.CryptoKey, publicKey: webcrypto.CryptoKey) {
  const shared = await crypto.subtle.deriveBits({ name: "X25519", public: publicKey }, privateKey, 256);
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const raw = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: utf8.encode(h.envelopeId),
    info: envelopeKeyInfo(h.purpose) }, ikm, 256);
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
async function aes(h: EnvelopeHeader, privateKey: webcrypto.CryptoKey, pub: Uint8Array) {
  const key = await crypto.subtle.importKey("spki", pub, { name: "X25519" }, false, []);
  return aesWithKey(h, privateKey, key);
}
let seq = 0;
export async function seal(session: Session, peer: RelayPeer, packet: ControlPacket): Promise<EncryptedEnvelope> {
  const h: EnvelopeHeader = { v: 1, envelopeId: crypto.randomUUID(), accountId: session.credentials.accountId, fromHostId: session.identity.hostId,
    toHostId: peer.hostId, ...(peer.grantId ? { grantId: peer.grantId } : {}), seq: ++seq, purpose: "ctrl:" + packet.kind, sentAt: Date.now() };
  const eph = await keyPair("X25519");
  const pub = new Uint8Array(await crypto.subtle.exportKey("spki", eph.publicKey));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const peerBoxKey = await cachedImportKey(`x-pub:${peer.boxPubKey}`, "spki", peer.boxPubKey, { name: "X25519" }, []);
  const key = await aesWithKey(h, eph.privateKey, peerBoxKey);
  const aad = envelopeAad(h);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, utf8.encode(JSON.stringify(packet))));
  const ciphertext = encrypted.slice(0, -16), tag = encrypted.slice(-16);
  const digest = await hash(join(aad, pub, iv, tag, await hash(ciphertext)));
  const signKey = await cachedImportKey(`ed-priv:${session.identity.signPrivKey}`, "pkcs8", session.identity.signPrivKey, "Ed25519", ["sign"]);
  return { ...h, ephPubKey: b64(pub), iv: b64(iv), tag: b64(tag), ciphertext: b64(ciphertext), sig: b64(await crypto.subtle.sign("Ed25519", signKey, digest)) };
}
export function matchesPeer(peer: RelayPeer, h: Pick<EnvelopeHeader, "accountId" | "fromHostId" | "grantId">): boolean {
  return h.accountId === peer.accountId && h.fromHostId === peer.hostId && h.grantId === peer.grantId;
}

export async function open(session: Session, peer: RelayPeer, h: EncryptedEnvelope, guard: ReplayGuard): Promise<ControlPacket> {
  if (!h || h.v !== 1 || !matchesPeer(peer, h) ||
    h.toHostId !== session.identity.hostId || !h.purpose?.startsWith("ctrl:")) throw new Error("中继信封身份不匹配");
  guard.assertFresh(h.fromHostId, h.envelopeId, h.sentAt);
  const bytes = await decrypt(session, peer, h, bin(h.ciphertext));
  const result: ControlPacket = JSON.parse(textDecoder.decode(bytes));
  guard.record(h.fromHostId, h.envelopeId);
  if (h.purpose !== "ctrl:" + result.kind) throw new Error("中继信封类型不匹配");
  return result;
}

async function decrypt(session: Session, peer: RelayPeer, h: EnvelopeHeader & Pick<EncryptedEnvelope, "ephPubKey" | "iv" | "tag" | "sig">, ciphertext: Uint8Array) {
  const pub = bin(h.ephPubKey), iv = bin(h.iv), tag = bin(h.tag);
  const aad = envelopeAad(h);
  const digest = await hash(join(aad, pub, iv, tag, await hash(ciphertext)));
  const signKey = await cachedImportKey(`ed-pub:${peer.signPubKey}`, "spki", peer.signPubKey, "Ed25519", ["verify"]);
  if (!await crypto.subtle.verify("Ed25519", signKey, bin(h.sig), digest)) throw new Error("无法核验电脑签名");
  const boxPrivKey = await cachedImportKey(`x-priv:${session.identity.boxPrivKey}`, "pkcs8", session.identity.boxPrivKey, { name: "X25519" }, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad },
    await aes(h, boxPrivKey, pub), join(ciphertext, tag)));
}

export async function sha256Hex(bytes: Uint8Array) {
  return Array.from(await hash(bytes), n => n.toString(16).padStart(2, "0")).join("");
}
export async function openImageChunk(session: Session, peer: RelayPeer, header: BulkFrameHeader, ciphertext: Uint8Array, guard: ReplayGuard, channel: "image" | "preview" = "image") {
  if (header.v !== 1 || header.kind !== "relay.bulk" || header.channel !== channel || !matchesPeer(peer, header) ||
    header.toHostId !== session.identity.hostId) throw new Error("图片来源不匹配");
  guard.assertFresh(peer.hostId, header.envelopeId, header.sentAt);
  const chunk = await decrypt(session, peer, { ...header, purpose: bulkPurpose(header) }, ciphertext);
  if (chunk.length !== header.plainBytes || await sha256Hex(chunk) !== header.plainSha256) throw new Error("图片分块校验失败");
  guard.record(peer.hostId, header.envelopeId);
  return chunk;
}
