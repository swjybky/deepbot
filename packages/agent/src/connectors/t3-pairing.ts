import { createHash, randomBytes } from "node:crypto";
import { networkInterfaces } from "node:os";
import { isLoopbackHost, isPrivateIpHost, readHttpText, requestHttp } from "../runtime/http.ts";
import { isRecord } from "../wire-values.ts";

/** Where a pasted T3 Code link points, and the one-time code that authorizes DeepBot there. */
export type T3Link = { endpoint: string; local: boolean; code?: string };
/** `approvalToken` is absent when T3 Code is only reachable over plain LAN HTTP; approvals then stay in T3 Code. */
export type T3Credentials = { token: string; approvalToken?: string };
/** Issues a one-time pairing code limited to these scopes. */
export type MintT3Code = (scopes: readonly string[]) => Promise<string>;

const CODE = /^[2-9A-HJ-NP-Z]{12}$/;
const APPROVAL_SCOPES = ["orchestration:read", "orchestration:operate"];
/** What T3 Code asks for before it lets a client start full-access threads. */
const DISPATCH_SCOPES = [...APPROVAL_SCOPES, "settings:write", "source-control:write"];
const MINT_SCOPE = "access:write";
const CALLBACK = new URL("http://127.0.0.1/deepbot-t3-callback");
const INVALID_CODE = "T3 Code 配对链接已失效或已用过，请重新创建一条";
const PASTE_LINK = "请粘贴 T3 Code 的配对链接，形如 http://主机:端口/pair#token=…";

function ownAddress(hostname: string) {
  const address = hostname.replace(/^\[|\]$/g, "");
  return Object.values(networkInterfaces()).some(entries => entries?.some(entry => entry.address === address));
}

export function parseT3Link(input: string): T3Link {
  let link = URL.parse(input.trim());
  // T3 Code's "open in app" link wraps the pairing link.
  if (link?.protocol === "t3code:") link = URL.parse(link.searchParams.get("pairingUrl") ?? "");
  const path = link?.pathname.replace(/\/$/, "");
  if (!link || !["http:", "https:"].includes(link.protocol) || link.username || link.password || (path !== "/pair" && path !== "/mcp"))
    throw new Error(PASTE_LINK);
  const token = new URLSearchParams(link.hash.slice(1)).get("token") ?? link.searchParams.get("token") ?? "";
  const code = token.toUpperCase().replace(/[\s-]/g, "");
  if (token ? !CODE.test(code) : path === "/pair") throw new Error("配对链接缺少有效配对码，请从 T3 Code 重新复制");
  // app.t3.codes/pair?host=… names the environment separately from the page that opens it.
  const address = URL.parse(link.searchParams.get("host") ?? link.origin);
  if (!address) throw new Error(PASTE_LINK);
  const local = isLoopbackHost(address.hostname) || (address.protocol === "http:" && ownAddress(address.hostname));
  if (local && !isLoopbackHost(address.hostname)) address.hostname = "127.0.0.1";
  return { endpoint: remoteT3Endpoint(address.origin), local, ...(code ? { code } : {}) };
}

async function post(endpoint: URL, signal: AbortSignal, path: string, body: object | URLSearchParams, failure: string, bearer?: string): Promise<Record<string, unknown>> {
  try {
    const response = await requestHttp(new URL(path, endpoint), {
      method: "POST",
      signal,
      headers: {
        ...(body instanceof URLSearchParams ? {} : { "content-type": "application/json" }),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: body instanceof URLSearchParams ? body : JSON.stringify(body),
    });
    if (response.ok) {
      const result: unknown = JSON.parse(await readHttpText(response, 256 * 1024, failure));
      if (isRecord(result)) return result;
    }
    await response.body?.cancel().catch(() => {});
  } catch {
    if (signal.aborted) throw new Error("连接 T3 Code 超时");
  }
  throw new Error(failure);
}

function bearerToken(result: Record<string, unknown>, failure: string): string {
  if (result.token_type !== "Bearer" || typeof result.access_token !== "string" || !/^[\x21-\x7e]+$/.test(result.access_token))
    throw new Error(failure);
  return result.access_token;
}

/** Redeem a pairing code for a durable MCP client bearer with the highest access the code grants. */
async function mcpSession(endpoint: URL, code: string, signal: AbortSignal): Promise<string> {
  const registered = await post(endpoint, signal, "/oauth/mcp/register", { client_name: "DeepBot", redirect_uris: [CALLBACK.href] },
    "无法注册 T3 Code MCP 客户端，请检查 T3 Code 服务");
  if (typeof registered.client_id !== "string" || !registered.client_id) throw new Error("T3 Code 未返回 MCP 客户端编号");

  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const authorize = (access: "full-access" | "auto") => post(endpoint, signal, "/oauth/mcp/decision", {
    authorization: {
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: CALLBACK.href,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      resource: endpoint.href,
    },
    decision: { _tag: "pairing-code", code, access },
  }, INVALID_CODE);
  // T3 Code keeps the code unspent when it refuses an access level the code does not cover.
  const decision = await authorize("full-access").catch(() => authorize("auto"));
  const redirect = typeof decision.redirectTo === "string" ? URL.parse(decision.redirectTo) : null;
  const authorized = redirect?.searchParams.get("code");
  if (redirect?.origin !== CALLBACK.origin || redirect.pathname !== CALLBACK.pathname || redirect.searchParams.get("state") !== state || !authorized)
    throw new Error(INVALID_CODE);

  const failure = "T3 Code 未能建立 MCP 会话，请重新创建配对链接";
  return bearerToken(await post(endpoint, signal, "/oauth/mcp/token", new URLSearchParams({
    grant_type: "authorization_code",
    code: authorized,
    client_id: registered.client_id,
    redirect_uri: CALLBACK.href,
    code_verifier: verifier,
    resource: endpoint.href,
  }), failure), failure);
}

/** Redeem a pairing code for a device session. T3 Code narrows the scopes to what the code grants. */
async function deviceSession(endpoint: URL, code: string, scopes: readonly string[], label: string, signal: AbortSignal) {
  const result = await post(endpoint, signal, "/oauth/token", new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
    requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    subject_token: code,
    scope: scopes.join(" "),
    client_label: label,
    client_device_type: "bot",
  }), INVALID_CODE);
  return { token: bearerToken(result, INVALID_CODE), scopes: typeof result.scope === "string" ? result.scope.split(" ") : [] };
}

/** Dispatching and approving are separate T3 Code sessions; each gets its own narrowly scoped code. */
export async function issueT3Credentials(endpointUrl: string, mint: MintT3Code, signal: AbortSignal): Promise<Required<T3Credentials>> {
  const endpoint = t3ApprovalEndpoint(endpointUrl);
  const [dispatch, approval] = await Promise.all([mint(DISPATCH_SCOPES), mint(APPROVAL_SCOPES)]);
  const [token, device] = await Promise.all([
    mcpSession(endpoint, dispatch, signal),
    deviceSession(endpoint, approval, APPROVAL_SCOPES, "DeepBot 审批", signal),
  ]);
  return { token, approvalToken: device.token };
}

/** Turn the single code in a pairing link into every credential DeepBot needs. */
export async function redeemT3Code(endpointUrl: string, code: string, signal: AbortSignal): Promise<T3Credentials> {
  const endpoint = new URL(endpointUrl);
  // Never send a session that can mint credentials over plain LAN HTTP.
  if (!allowsApproval(endpoint)) return { token: await mcpSession(endpoint, code, signal) };
  const setup = await deviceSession(endpoint, code, [...DISPATCH_SCOPES, MINT_SCOPE], "DeepBot 接入", signal);
  if (!setup.scopes.includes(MINT_SCOPE)) throw new Error("这条配对链接的权限不够，请在 T3 Code 用默认权限重新创建一条");
  return issueT3Credentials(endpointUrl, async scopes => {
    const failure = "T3 Code 没有签发授权，请重新创建配对链接";
    const minted = await post(endpoint, signal, "/api/auth/pairing-token",
      { label: "DeepBot", scopes: scopes.filter(scope => setup.scopes.includes(scope)) }, failure, setup.token);
    if (typeof minted.credential !== "string") throw new Error(failure);
    return minted.credential;
  }, signal);
}

function allowsApproval(endpoint: URL) {
  return endpoint.protocol === "https:" || (endpoint.protocol === "http:" && isLoopbackHost(endpoint.hostname));
}

export function t3ApprovalEndpoint(endpointUrl: string) {
  const endpoint = new URL(endpointUrl);
  if (!allowsApproval(endpoint)) throw new Error("T3 Code 审批连接需要本机回环地址或 HTTPS");
  return endpoint;
}

export function remoteT3Endpoint(input: string): string {
  const address = input.trim();
  const url = URL.parse(address);
  if (!/^https?:\/\/[^/]/i.test(address) || /[\\?#\s]/.test(address) || !url ||
    url.username || url.password || !["/", "/mcp", "/mcp/"].includes(url.pathname))
    throw new Error("请输入 T3 Code 的环境地址或 MCP 地址");
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname) && !isPrivateIpHost(url.hostname))
    throw new Error("T3 Code 派活连接的 HTTP 地址需要使用本机回环或局域网私有 IP，其他地址请使用 HTTPS");
  return new URL("/mcp", url).href;
}

export async function t3Environment(endpoint: string, signal: AbortSignal): Promise<{ environmentId: string; label?: string }> {
  try {
    const response = await requestHttp(new URL("/.well-known/t3/environment", endpoint), { signal });
    if (response.ok) {
      const value: unknown = JSON.parse(await readHttpText(response, 256 * 1024, "T3 Code 环境响应过大"));
      if (isRecord(value) && typeof value.environmentId === "string" && value.environmentId.trim())
        return { environmentId: value.environmentId, ...(typeof value.label === "string" ? { label: value.label } : {}) };
    } else await response.body?.cancel();
  } catch {
    if (signal.aborted) throw new Error("连接 T3 Code 超时");
  }
  throw new Error("无法读取 T3 Code 环境，请检查连接地址");
}
