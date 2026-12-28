import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import type { HostMessage, ShareCard } from "../protocol.ts";
import type { AccountCredentials, HostIdentity, RelaySharePreview } from "./types.ts";
import { CoordinatorHttpError } from "./http-client.ts";

export type ShareCommand = Extract<HostMessage, { type: "share.create" | "share.redeem" | "share.inspect" | "share.revoke" | "share.list" }>;
export const isShareCommand = (cmd: HostMessage): cmd is ShareCommand => cmd.type.startsWith("share.");

const INVITE_PATTERN = /^deepbot:\/\/share\/(([A-Za-z0-9_-]{43})~([A-Za-z0-9_-]{43})~[A-Za-z0-9_-]{24})#([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const digest = (value: string) => createHash("sha256").update(value, "utf8");
const keyTag = (der: string) => createHash("sha256").update(Buffer.from(der, "base64")).digest("base64url");
export const shareDisplayName = (email: string) => email.split("@", 1)[0]?.slice(0, 64) || "DeepBot 用户";

export function parseShareLink(raw: string, coordinatorUrl: string) {
  const invite = INVITE_PATTERN.exec(raw.trim());
  if (!invite) throw new CoordinatorHttpError(400, "SHARE_LINK_INVALID", "这个链接已失效或已被使用，请让对方重新分享");
  const inviteId = invite[1]!, serviceTag = invite[2]!, signKeyTag = invite[3]!, secret = invite[4]!, hostKeyFp = invite[5]!;
  if (serviceTag !== digest(coordinatorUrl).digest("base64url")) {
    throw new CoordinatorHttpError(409, "SHARE_OTHER_COORDINATOR", "这个链接来自另一个协调服务");
  }
  return { inviteId, serviceTag, signKeyTag, secret, hostKeyFp };
}

function hasBloubCardFields(card: ShareCard): boolean {
  return card.avatarExpression !== undefined || card.avatarMaterial !== undefined || card.avatarView !== undefined;
}

function cardMessage(card: ShareCard, serviceTag: string, secretHash: string, accountId: string, home: { hostId: string; boxPubKey: string }, epoch: number) {
  if (hasBloubCardFields(card)) {
    return Buffer.from(JSON.stringify([
      "deepbot-share-card-v2",
      serviceTag,
      secretHash,
      accountId,
      home.hostId,
      epoch,
      home.boxPubKey,
      card.botId,
      card.name,
      card.shape,
      card.color,
      card.avatarExpression ?? "",
      card.avatarMaterial ?? "",
      card.avatarView ?? "",
      card.ownerName,
      card.hostLabel,
    ]), "utf8");
  }
  return Buffer.from(JSON.stringify(["deepbot-share-card-v1", serviceTag, secretHash, accountId, home.hostId, epoch,
    home.boxPubKey, card.botId, card.name, card.shape, card.color, card.ownerName, card.hostLabel]), "utf8");
}

export function createShareProof(card: ShareCard, ownerEpoch: number, session: AccountCredentials, identity: HostIdentity) {
  const secret = randomBytes(32).toString("base64url");
  const secretHash = digest(secret).digest("hex"), serviceTag = digest(session.coordinatorUrl).digest("base64url");
  const privateKey = createPrivateKey({ key: Buffer.from(identity.signPrivKey, "base64"), format: "der", type: "pkcs8" });
  const cardSignature = sign(null, cardMessage(card, serviceTag, secretHash, session.accountId, identity, ownerEpoch), privateKey).toString("base64");
  return { body: { card, ownerEpoch, serviceTag, secretHash, cardSignature }, secret, hostKeyFp: keyTag(identity.boxPubKey) };
}

export function verifySharePreview(preview: RelaySharePreview, link: ReturnType<typeof parseShareLink>): void {
  try {
    const { home } = preview;
    if (keyTag(home.boxPubKey) !== link.hostKeyFp || keyTag(home.signPubKey) !== link.signKeyTag) throw new Error("key");
    const publicKey = createPublicKey({ key: Buffer.from(home.signPubKey, "base64"), format: "der", type: "spki" });
    const transcript = cardMessage(preview.card, link.serviceTag, digest(link.secret).digest("hex"), preview.ownerAccountId, home, home.ownerEpoch);
    if (!verify(null, transcript, publicKey, Buffer.from(preview.cardSignature, "base64"))) throw new Error("signature");
  } catch {
    throw new CoordinatorHttpError(409, "SHARE_HOST_KEY_MISMATCH", "无法验证归属电脑，请让对方重新分享");
  }
}
