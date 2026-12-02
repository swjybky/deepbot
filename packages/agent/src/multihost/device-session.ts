import type { AccountCredentials, HostIdentity } from "./types.ts";

export function isLoopbackHost(hostname: string) {
  return hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

export function validateCoordinatorUrl(raw: string): string {
  if (!raw.trim()) throw new Error("请输入协调服务地址");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("协调服务地址无效"); }
  if (url.username || url.password) throw new Error("协调服务地址不能包含内嵌凭据");
  // URL canonicalizes IPv4 before hostname is read.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) throw new Error("协调服务仅允许 HTTPS（本机回环地址可使用 HTTP）");
  return url.origin + url.pathname.replace(/\/+$/, "");
}

export type AuthChallengePurpose = "login" | "register";
type PublicIdentity = Pick<HostIdentity, "hostId" | "deviceId" | "label" | "platform" | "signPubKey" | "boxPubKey" | "pubKeyFingerprint">;
export type AuthChallengeTranscript = PublicIdentity & {
  purpose: AuthChallengePurpose; challengeId: string; nonce: string; accountId: string;
  email: string; issuedAt: number; expiresAt: number; inviteCodeHash?: string;
};

export function challengeMessage(t: AuthChallengeTranscript): string {
  return JSON.stringify(["deepbot-auth-challenge-v1", t.purpose, t.challengeId, t.nonce, t.accountId,
    t.email, t.hostId, t.deviceId, t.label, t.platform, t.signPubKey, t.boxPubKey, t.pubKeyFingerprint,
    t.issuedAt, t.expiresAt, t.inviteCodeHash ?? ""]);
}

export type CoordinatorPost = <T extends Record<string, unknown>>(path: string, body: object, token?: string) => Promise<T>;

export async function loginDevice(
  identity: PublicIdentity, input: { coordinatorUrl: string; email: string; password: string; inviteCode?: string },
  post: CoordinatorPost, sign: (challenge: AuthChallengeTranscript) => string | Promise<string>,
): Promise<AccountCredentials> {
  const { hostId, deviceId, label, platform, signPubKey, boxPubKey, pubKeyFingerprint } = identity;
  const email = input.email.trim().toLowerCase(), inviteCode = input.inviteCode?.trim();
  const purpose = inviteCode ? "register" : "login";
  const publicFields = { hostId, deviceId, label, platform, signPubKey, boxPubKey, pubKeyFingerprint, email };
  const body = { ...publicFields, password: input.password, ...(inviteCode ? { inviteCode } : {}) };
  const challenge = await post<AuthChallengeTranscript>("/api/v1/auth/challenge", { ...body, purpose });
  if (challenge.purpose !== purpose || !challenge.accountId || !challenge.challengeId || !challenge.nonce ||
    Object.keys(publicFields).some(k => challenge[k as keyof typeof publicFields] !== publicFields[k as keyof typeof publicFields])) {
    throw new Error("协调服务返回的认证挑战与本机设备身份不一致");
  }
  const reply = await post<{ accountId?: string; email?: string; account?: { id: string; email: string }; deviceToken: string }>(
    "/api/v1/auth/" + purpose, { ...body, challengeId: challenge.challengeId, signature: await sign(challenge) });
  const accountId = reply.accountId ?? reply.account?.id;
  if (!reply.deviceToken || !accountId || (purpose === "login" && accountId !== challenge.accountId)) throw new Error("协调服务返回了无效的登录凭据");
  return { version: 1, coordinatorUrl: input.coordinatorUrl, accountId, email: reply.email ?? reply.account?.email ?? email,
    hostId, deviceId, deviceToken: reply.deviceToken, loggedInAt: Date.now() };
}

export async function relayEndpoint(credentials: AccountCredentials, lane: "control" | "bulk", post: CoordinatorPost, shareVersion?: 1) {
  const { ticket } = await post<{ ticket: string }>("/api/v1/ws-ticket", { lane, ...(lane === "control" && shareVersion ? { shareVersion } : {}) }, credentials.deviceToken);
  if (!ticket) throw new Error("协调服务未签发中继票据");
  return toWebSocketUrl(credentials.coordinatorUrl, "/ws/v1/" + lane, ticket);
}

function toWebSocketUrl(baseUrl: string, path: string, ticket: string): string {
  const url = new URL(path, baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("ticket", ticket);
  return url.toString();
}
