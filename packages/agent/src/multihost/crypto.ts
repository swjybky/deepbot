import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import type { BulkFrameHeader, EncryptedEnvelope } from "./types.ts";

import { challengeMessage, type AuthChallengeTranscript } from "./device-session.ts";
import { bulkPurpose, envelopeAad, envelopeKeyInfo, ReplayGuard, splitBinaryFrame } from "./control-wire.ts";
export { ReplayGuard };
export type { AuthChallengePurpose, AuthChallengeTranscript } from "./device-session.ts";

const BINARY_MAGIC_0 = 0x44; // 'D'
const BINARY_MAGIC_1 = 0x42; // 'B'
const BINARY_VERSION = 1;
const KEY_CACHE_LIMIT = 256;
const privateKeyCache = new Map<string, KeyObject>();
const publicKeyCache = new Map<string, KeyObject>();

function getCachedPrivateKey(derBase64: string): KeyObject {
  const existing = privateKeyCache.get(derBase64);
  if (existing) return existing;
  const key = createPrivateKey({ key: Buffer.from(derBase64, "base64"), format: "der", type: "pkcs8" });
  if (privateKeyCache.size >= KEY_CACHE_LIMIT) {
    privateKeyCache.delete(privateKeyCache.keys().next().value!);
  }
  privateKeyCache.set(derBase64, key);
  return key;
}

function getCachedPublicKey(derBase64: string): KeyObject {
  const existing = publicKeyCache.get(derBase64);
  if (existing) return existing;
  const key = createPublicKey({ key: Buffer.from(derBase64, "base64"), format: "der", type: "spki" });
  if (publicKeyCache.size >= KEY_CACHE_LIMIT) {
    publicKeyCache.delete(publicKeyCache.keys().next().value!);
  }
  publicKeyCache.set(derBase64, key);
  return key;
}
export type HostKeys = {
  signPubKey: string;
  signPrivKey: string;
  boxPubKey: string;
  boxPrivKey: string;
  pubKeyFingerprint: string;
};

export function computePubKeyFingerprint(signPubKey: string): string {
  return createHash("sha256").update(Buffer.from(signPubKey, "base64")).digest("hex").slice(0, 16);
}

export function buildAuthChallengeMessage(transcript: AuthChallengeTranscript): Buffer {
  return Buffer.from(challengeMessage(transcript), "utf8");
}

export function signAuthChallenge(transcript: AuthChallengeTranscript, signPrivKey: string): string {
  return sign(null, buildAuthChallengeMessage(transcript), getCachedPrivateKey(signPrivKey)).toString("base64");
}

export function generateHostKeyPairs(): HostKeys {
  const ed = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const x = generateKeyPairSync("x25519", {
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "der" },
  });
  const signPubKey = ed.publicKey.toString("base64");
  const signPrivKey = ed.privateKey.toString("base64");
  const boxPubKey = x.publicKey.toString("base64");
  const boxPrivKey = x.privateKey.toString("base64");
  const pubKeyFingerprint = computePubKeyFingerprint(signPubKey);
  return { signPubKey, signPrivKey, boxPubKey, boxPrivKey, pubKeyFingerprint };
}

function transcriptDigest(
  aad: Uint8Array,
  ephPubDer: Buffer,
  iv: Buffer,
  tag: Buffer,
  ciphertext: Buffer,
): Buffer {
  const ctHash = createHash("sha256").update(ciphertext).digest();
  return createHash("sha256")
    .update(aad)
    .update(ephPubDer)
    .update(iv)
    .update(tag)
    .update(ctHash)
    .digest();
}

function encryptRaw(params: {
  plaintext: Buffer;
  envelopeId: string;
  accountId: string;
  grantId?: string;
  fromHostId: string;
  toHostId: string;
  seq: number;
  purpose: string;
  sentAt: number;
  senderSignPrivKey: string;
  recipientBoxPubKey: string;
}) {
  const eph = generateKeyPairSync("x25519");
  const ephPubDer = eph.publicKey.export({ type: "spki", format: "der" });
  const shared = diffieHellman({
    privateKey: eph.privateKey,
    publicKey: getCachedPublicKey(params.recipientBoxPubKey),
  });
  const aesKey = Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.from(params.envelopeId, "utf8"),
      envelopeKeyInfo(params.purpose),
      32,
    ),
  );
  const iv = randomBytes(12);
  const aad = envelopeAad({ ...params, v: 1 });
  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(params.plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const digest = transcriptDigest(aad, ephPubDer, iv, tag, ciphertext);
  const sig = sign(null, digest, getCachedPrivateKey(params.senderSignPrivKey)).toString("base64");

  return {
    ephPubKey: ephPubDer.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext,
    sig,
  };
}

function decryptRaw(params: {
  envelopeId: string;
  accountId: string;
  grantId?: string;
  fromHostId: string;
  toHostId: string;
  seq: number;
  purpose: string;
  sentAt: number;
  ephPubKey: string;
  iv: string;
  tag: string;
  ciphertext: Buffer;
  sig: string;
  senderSignPubKey: string;
  recipientBoxPrivKey: string;
}): Buffer {
  const aad = envelopeAad({ ...params, v: 1 });
  const ephPubDer = Buffer.from(params.ephPubKey, "base64");
  const iv = Buffer.from(params.iv, "base64");
  const tag = Buffer.from(params.tag, "base64");
  const sig = Buffer.from(params.sig, "base64");
  const digest = transcriptDigest(aad, ephPubDer, iv, tag, params.ciphertext);

  const sigOk = verify(null, digest, getCachedPublicKey(params.senderSignPubKey), sig);
  if (!sigOk) {
    throw new Error("E2EE_SIGNATURE_INVALID");
  }

  const shared = diffieHellman({
    privateKey: getCachedPrivateKey(params.recipientBoxPrivKey),
    publicKey: createPublicKey({ key: ephPubDer, format: "der", type: "spki" }),
  });
  const aesKey = Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.from(params.envelopeId, "utf8"),
      envelopeKeyInfo(params.purpose),
      32,
    ),
  );
  const decipher = createDecipheriv("aes-256-gcm", aesKey, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(params.ciphertext), decipher.final()]);
  } catch {
    throw new Error("E2EE_DECRYPT_FAILED");
  }
}

export function sealJsonEnvelope<T>(params: {
  payload: T;
  accountId: string;
  grantId?: string;
  fromHostId: string;
  toHostId: string;
  seq: number;
  purpose: string;
  senderSignPrivKey: string;
  recipientBoxPubKey: string;
}): EncryptedEnvelope {
  const envelopeId = randomUUID();
  const sentAt = Date.now();
  const plaintext = Buffer.from(JSON.stringify(params.payload), "utf8");
  const sealed = encryptRaw({
    plaintext,
    envelopeId,
    accountId: params.accountId,
    ...(params.grantId ? { grantId: params.grantId } : {}),
    fromHostId: params.fromHostId,
    toHostId: params.toHostId,
    seq: params.seq,
    purpose: params.purpose,
    sentAt,
    senderSignPrivKey: params.senderSignPrivKey,
    recipientBoxPubKey: params.recipientBoxPubKey,
  });
  return {
    v: 1,
    envelopeId,
    accountId: params.accountId,
    ...(params.grantId ? { grantId: params.grantId } : {}),
    fromHostId: params.fromHostId,
    toHostId: params.toHostId,
    seq: params.seq,
    purpose: params.purpose,
    sentAt,
    ephPubKey: sealed.ephPubKey,
    iv: sealed.iv,
    tag: sealed.tag,
    ciphertext: sealed.ciphertext.toString("base64"),
    sig: sealed.sig,
  };
}

export function openJsonEnvelope<T>(params: {
  envelope: EncryptedEnvelope;
  expectedAccountId: string;
  expectedGrantId?: string;
  expectedFromHostId: string;
  expectedToHostId: string;
  senderSignPubKey: string;
  recipientBoxPrivKey: string;
  replayGuard: ReplayGuard;
}): T {
  const env = params.envelope;
  if (
    env.v !== 1 ||
    env.accountId !== params.expectedAccountId ||
    env.grantId !== params.expectedGrantId ||
    env.fromHostId !== params.expectedFromHostId ||
    env.toHostId !== params.expectedToHostId
  ) {
    throw new Error("E2EE_ENVELOPE_MISMATCH");
  }
  params.replayGuard.assertFresh(env.fromHostId, env.envelopeId, env.sentAt);
  const plaintext = decryptRaw({
    envelopeId: env.envelopeId,
    accountId: env.accountId,
    ...(env.grantId ? { grantId: env.grantId } : {}),
    fromHostId: env.fromHostId,
    toHostId: env.toHostId,
    seq: env.seq,
    purpose: env.purpose,
    sentAt: env.sentAt,
    ephPubKey: env.ephPubKey,
    iv: env.iv,
    tag: env.tag,
    ciphertext: Buffer.from(env.ciphertext, "base64"),
    sig: env.sig,
    senderSignPubKey: params.senderSignPubKey,
    recipientBoxPrivKey: params.recipientBoxPrivKey,
  });
  params.replayGuard.record(env.fromHostId, env.envelopeId);
  return JSON.parse(plaintext.toString("utf8")) as T;
}

export function buildBinaryChunkFrame(header: BulkFrameHeader, ciphertext: Buffer): Buffer {
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const frame = Buffer.allocUnsafe(7 + headerBuf.length + ciphertext.length);
  frame[0] = BINARY_MAGIC_0;
  frame[1] = BINARY_MAGIC_1;
  frame[2] = BINARY_VERSION;
  frame.writeUInt32BE(headerBuf.length, 3);
  headerBuf.copy(frame, 7);
  ciphertext.copy(frame, 7 + headerBuf.length);
  return frame;
}

export function parseBinaryChunkFrame(frame: Buffer): { header: BulkFrameHeader; ciphertext: Buffer } {
  const { header, offset } = splitBinaryFrame(frame);
  return { header, ciphertext: frame.subarray(offset) };
}

export function sealBinaryChunk(params: {
  chunk: Buffer;
  accountId: string;
  grantId?: string;
  fromHostId: string;
  toHostId: string;
  streamId: string;
  channel: "image" | "migration" | "preview";
  assetKind?: "bundle" | "image" | "workspace";
  assetName?: string;
  seq: number;
  chunkIndex: number;
  totalChunks: number;
  senderSignPrivKey: string;
  recipientBoxPubKey: string;
}): Buffer {
  const envelopeId = randomUUID();
  const sentAt = Date.now();
  const plainSha256 = createHash("sha256").update(params.chunk).digest("hex");
  const purpose = bulkPurpose(params);
  const sealed = encryptRaw({
    plaintext: params.chunk,
    envelopeId,
    accountId: params.accountId,
    ...(params.grantId ? { grantId: params.grantId } : {}),
    fromHostId: params.fromHostId,
    toHostId: params.toHostId,
    seq: params.seq,
    purpose,
    sentAt,
    senderSignPrivKey: params.senderSignPrivKey,
    recipientBoxPubKey: params.recipientBoxPubKey,
  });
  const header: BulkFrameHeader = {
    v: 1,
    kind: "relay.bulk",
    envelopeId,
    accountId: params.accountId,
    ...(params.grantId ? { grantId: params.grantId } : {}),
    fromHostId: params.fromHostId,
    toHostId: params.toHostId,
    streamId: params.streamId,
    channel: params.channel,
    ...(params.assetKind ? { assetKind: params.assetKind } : {}),
    ...(params.assetName ? { assetName: params.assetName } : {}),
    seq: params.seq,
    chunkIndex: params.chunkIndex,
    totalChunks: params.totalChunks,
    plainBytes: params.chunk.length,
    plainSha256,
    sentAt,
    ephPubKey: sealed.ephPubKey,
    iv: sealed.iv,
    tag: sealed.tag,
    sig: sealed.sig,
  };
  return buildBinaryChunkFrame(header, sealed.ciphertext);
}

export function openBinaryChunk(params: {
  frame: Buffer;
  expectedAccountId: string;
  expectedGrantId?: string;
  expectedToHostId: string;
  resolveSender: (fromHostId: string) => { signPubKey: string; boxPubKey: string } | undefined;
  recipientBoxPrivKey: string;
  replayGuard: ReplayGuard;
}): { header: BulkFrameHeader; chunk: Buffer } {
  const { header, ciphertext } = parseBinaryChunkFrame(params.frame);
  if (
    header.v !== 1 ||
    header.kind !== "relay.bulk" ||
    header.accountId !== params.expectedAccountId ||
    header.grantId !== params.expectedGrantId ||
    header.toHostId !== params.expectedToHostId
  ) {
    throw new Error("E2EE_BULK_HEADER_MISMATCH");
  }
  const sender = params.resolveSender(header.fromHostId);
  if (!sender) {
    throw new Error("E2EE_UNKNOWN_SENDER");
  }
  params.replayGuard.assertFresh(header.fromHostId, header.envelopeId, header.sentAt);
  const purpose = bulkPurpose(header);
  const chunk = decryptRaw({
    envelopeId: header.envelopeId,
    accountId: header.accountId,
    ...(header.grantId ? { grantId: header.grantId } : {}),
    fromHostId: header.fromHostId,
    toHostId: header.toHostId,
    seq: header.seq,
    purpose,
    sentAt: header.sentAt,
    ephPubKey: header.ephPubKey,
    iv: header.iv,
    tag: header.tag,
    ciphertext,
    sig: header.sig,
    senderSignPubKey: sender.signPubKey,
    recipientBoxPrivKey: params.recipientBoxPrivKey,
  });
  const actualSha = createHash("sha256").update(chunk).digest("hex");
  if (actualSha !== header.plainSha256 || chunk.length !== header.plainBytes) {
    throw new Error("E2EE_CHUNK_DIGEST_MISMATCH");
  }
  params.replayGuard.record(header.fromHostId, header.envelopeId);
  return { header, chunk };
}
