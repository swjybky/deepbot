import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { AuthService, type AuthenticatedSession, type AuthChallengePurpose, type DeviceIdentityInput, type DeviceRegistrationInput } from "./auth.ts";
import { CoordinatorDb, CoordinatorError } from "./db.ts";
import { LeaseService } from "./leases.ts";
import { ShareService } from "./shares.ts";
import type {
  CoordinatorMetrics,
  DeviceInfo,
  LaneName,
  LeaseRegistrationItem,
  ShareGrant,
} from "./types.ts";

const MAX_HTTP_BODY_BYTES = 256 * 1024;
const CONTROL_MAX_FRAME_BYTES = 256 * 1024;
const BULK_MAX_FRAME_BYTES = 8 * 1024 * 1024;
const BULK_HIGH_WATER_BYTES = 2 * 1024 * 1024;
const DEFAULT_WS_HEARTBEAT_INTERVAL_MS = 30_000;
const BINARY_MAGIC_0 = 0x44; // 'D'
const BINARY_MAGIC_1 = 0x42; // 'B'
const BINARY_VERSION = 1;
const SHARE_BLOUB_EXPRESSIONS: ReadonlySet<string> = new Set([
  "natural",
  "focus",
  "curious",
  "unsure",
  "smile",
  "surprise",
  "concern",
  "firm",
  "drowsy",
]);
const SHARE_BLOUB_MATERIALS: ReadonlySet<string> = new Set(["flat", "sticker", "matrix", "plush"]);
const SHARE_BLOUB_VIEWS: ReadonlySet<string> = new Set(["auto", "center", "up", "side"]);

export type CoordinatorServerOptions = {
  dbPath: string;
  host?: string;
  port?: number;
  singleAccount?: boolean;
  wsHeartbeatIntervalMs?: number;
};

type ClientConn = {
  tokenHash: string;
  accountId: string;
  hostId: string;
  deviceId: string;
  lane: LaneName;
  socket: WebSocket;
  alive: boolean;
};

type BulkRouteHeader = {
  kind: string;
  fromHostId: string;
  toHostId: string;
  streamId?: string;
  headerLength: number;
  fields: Record<string, unknown>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > MAX_HTTP_BODY_BYTES) {
      throw new CoordinatorError(413, "PAYLOAD_TOO_LARGE", "请求体过大");
    }
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new CoordinatorError(400, "INVALID_JSON", "请求体不是有效 JSON");
  }
  if (!isRecord(parsed)) {
    throw new CoordinatorError(400, "INVALID_JSON", "请求体必须是 JSON 对象");
  }
  return parsed;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || !value.trim()) {
    throw new CoordinatorError(400, "MISSING_FIELD", `缺少必填字段：${key}`);
  }
  return value;
}

function parseDeviceIdentityInput(body: Record<string, unknown>): DeviceIdentityInput {
  return {
    email: requireString(body, "email"),
    password: requireString(body, "password"),
    hostId: requireString(body, "hostId"),
    deviceId: requireString(body, "deviceId"),
    label: requireString(body, "label"),
    platform: requireString(body, "platform"),
    signPubKey: requireString(body, "signPubKey"),
    boxPubKey: requireString(body, "boxPubKey"),
    pubKeyFingerprint: requireString(body, "pubKeyFingerprint"),
  };
}

function parseDeviceAuthInput(body: Record<string, unknown>): DeviceRegistrationInput {
  const base = parseDeviceIdentityInput(body);
  const challengeId = typeof body.challengeId === "string" ? body.challengeId.trim() : "";
  const signature = typeof body.signature === "string" ? body.signature.trim() : "";
  if (!challengeId || !signature) {
    throw new CoordinatorError(401, "AUTH_CHALLENGE_REQUIRED", "登录与注册必须完成设备私钥挑战签名");
  }
  return { ...base, challengeId, signature };
}

function rawToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  return Buffer.concat(raw);
}

function parseBulkHeader(buf: Buffer): BulkRouteHeader | undefined {
  if (buf.length < 7 || buf[0] !== BINARY_MAGIC_0 || buf[1] !== BINARY_MAGIC_1 || buf[2] !== BINARY_VERSION) {
    return undefined;
  }
  const headerLen = buf.readUInt32BE(3);
  if (headerLen < 2 || headerLen > 32 * 1024 || 7 + headerLen > buf.length) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.subarray(7, 7 + headerLen).toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (
    typeof parsed.kind !== "string" ||
    typeof parsed.fromHostId !== "string" ||
    typeof parsed.toHostId !== "string"
  ) {
    return undefined;
  }
  return {
    kind: parsed.kind,
    fromHostId: parsed.fromHostId,
    toHostId: parsed.toHostId,
    headerLength: headerLen,
    fields: parsed,
    ...(typeof parsed.streamId === "string" ? { streamId: parsed.streamId } : {}),
  };
}

function sharedBulkFrame(buf: Buffer, header: BulkRouteHeader, fromAccountId: string, grantId: string): Buffer {
  const route = Buffer.from(JSON.stringify({ ...header.fields, fromAccountId, grantId }), "utf8");
  const prefix = Buffer.from(buf.subarray(0, 7));
  prefix.writeUInt32BE(route.length, 3);
  return Buffer.concat([prefix, route, buf.subarray(7 + header.headerLength)]);
}

export class CoordinatorServer {
  readonly db: CoordinatorDb;
  readonly auth: AuthService;
  readonly leases: LeaseService;
  readonly shares: ShareService;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly wsHeartbeatIntervalMs: number;
  private readonly httpServer: Server;
  private readonly controlWss: WebSocketServer;
  private readonly bulkWss: WebSocketServer;
  private wsHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private readonly controlSockets = new Map<string, Set<ClientConn>>();
  private readonly controlByAccount = new Map<string, Set<ClientConn>>();
  private readonly bulkSockets = new Map<string, Set<ClientConn>>();
  private readonly startedAt = Date.now();
  private readonly startCpu = process.cpuUsage();
  private listeningPort = 0;
  private peakRssBytes = process.memoryUsage().rss;
  private controlRxBytes = 0;
  private controlTxBytes = 0;
  private controlRxFrames = 0;
  private controlTxFrames = 0;
  private bulkRxBytes = 0;
  private bulkTxBytes = 0;
  private bulkRxFrames = 0;
  private bulkTxFrames = 0;
  private bulkThrottleEvents = 0;

  constructor(options: CoordinatorServerOptions) {
    this.db = new CoordinatorDb(options.dbPath);
    this.auth = new AuthService(this.db, {
      ...(options.singleAccount !== undefined ? { singleAccount: options.singleAccount } : {}),
    });
    this.leases = new LeaseService(this.db);
    this.shares = new ShareService(this.db, this.auth, this.leases, options.singleAccount ?? true);
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.wsHeartbeatIntervalMs = options.wsHeartbeatIntervalMs ?? DEFAULT_WS_HEARTBEAT_INTERVAL_MS;

    this.controlWss = new WebSocketServer({
      noServer: true,
      maxPayload: CONTROL_MAX_FRAME_BYTES,
      perMessageDeflate: false,
    });
    this.bulkWss = new WebSocketServer({
      noServer: true,
      maxPayload: BULK_MAX_FRAME_BYTES,
      perMessageDeflate: false,
    });
    this.httpServer = createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    this.httpServer.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
  }

  get port(): number {
    return this.listeningPort;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.listeningPort}`;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.httpServer.once("error", onError);
      this.httpServer.listen(this.requestedPort, this.host, () => {
        this.httpServer.off("error", onError);
        const addr = this.httpServer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Coordinator 监听地址无效"));
          return;
        }
        this.listeningPort = addr.port;
        resolve();
      });
    });
    if (this.wsHeartbeatIntervalMs > 0) {
      clearInterval(this.wsHeartbeatTimer);
      this.wsHeartbeatTimer = setInterval(() => this.sweepDeadSockets(), this.wsHeartbeatIntervalMs);
      this.wsHeartbeatTimer.unref();
    }
    return { host: this.host, port: this.listeningPort, baseUrl: this.baseUrl };
  }

  async close(): Promise<void> {
    if (this.wsHeartbeatTimer) {
      clearInterval(this.wsHeartbeatTimer);
      this.wsHeartbeatTimer = undefined;
    }
    const httpClosed = new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
    });
    for (const set of [...this.controlSockets.values(), ...this.bulkSockets.values()]) {
      for (const conn of set) {
        try {
          conn.socket.close(1001, "SERVER_CLOSING");
        } catch {}
      }
    }
    this.controlSockets.clear();
    this.controlByAccount.clear();
    this.bulkSockets.clear();
    await new Promise<void>((resolve) => this.controlWss.close(() => resolve()));
    await new Promise<void>((resolve) => this.bulkWss.close(() => resolve()));
    this.httpServer.closeAllConnections();
    await httpClosed;
    this.db.close();
  }

  getMetrics(): CoordinatorMetrics {
    const mem = process.memoryUsage();
    this.peakRssBytes = Math.max(this.peakRssBytes, mem.rss);
    const cpu = process.cpuUsage(this.startCpu);
    let controlConnections = 0;
    for (const set of this.controlSockets.values()) controlConnections += set.size;
    let bulkConnections = 0;
    for (const set of this.bulkSockets.values()) bulkConnections += set.size;
    return {
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      cpuUserMicros: cpu.user,
      cpuSystemMicros: cpu.system,
      controlConnections,
      bulkConnections,
      controlRxBytes: this.controlRxBytes,
      controlTxBytes: this.controlTxBytes,
      controlRxFrames: this.controlRxFrames,
      controlTxFrames: this.controlTxFrames,
      bulkRxBytes: this.bulkRxBytes,
      bulkTxBytes: this.bulkTxBytes,
      bulkRxFrames: this.bulkRxFrames,
      bulkTxFrames: this.bulkTxFrames,
      bulkThrottleEvents: this.bulkThrottleEvents,
      uptimeMs: Date.now() - this.startedAt,
    };
  }

  getPeakRssBytes(): number {
    this.peakRssBytes = Math.max(this.peakRssBytes, process.memoryUsage().rss);
    return this.peakRssBytes;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    try {
      const url = new URL(req.url ?? "/", this.baseUrl);
      const method = req.method ?? "GET";

      if (method === "GET" && url.pathname === "/health") {
        const releaseVersion = process.env.DEEPBOT_COORDINATOR_RELEASE_VERSION?.trim();
        sendJson(res, 200, {
          ok: true,
          status: "ok",
          version: 1,
          ...(releaseVersion ? { releaseVersion } : {}),
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/auth/challenge") {
        const body = await readJsonBody(req);
        const input = parseDeviceIdentityInput(body);
        const inviteCode = typeof body.inviteCode === "string" && body.inviteCode.trim() ? body.inviteCode.trim() : undefined;
        const purpose: AuthChallengePurpose =
          body.purpose === "register" ? "register" : body.purpose === "login" ? "login" : inviteCode ? "register" : "login";
        const challenge = await this.auth.issueAuthChallenge({
          ...input,
          purpose,
          ...(inviteCode ? { inviteCode } : {}),
        });
        sendJson(res, 200, { ok: true, ...challenge });
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/auth/register") {
        const body = await readJsonBody(req);
        const input = parseDeviceAuthInput(body);
        const inviteCode = requireString(body, "inviteCode");
        const result = await this.auth.registerWithInvite({ ...input, inviteCode });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/auth/login") {
        const body = await readJsonBody(req);
        const input = parseDeviceAuthInput(body);
        const result = await this.auth.loginDevice(input);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      const session = this.auth.authenticateBearer(req.headers.authorization);

      if (method === "POST" && url.pathname === "/api/v1/auth/logout") {
        this.auth.logoutSession(session.tokenHash);
        this.disconnectHost(session.hostId, 4401, "TOKEN_REVOKED", session.tokenHash);
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/ws-ticket") {
        const body = await readJsonBody(req);
        const lane = body.lane === "bulk" ? "bulk" : body.lane === "control" ? "control" : undefined;
        if (!lane) throw new CoordinatorError(400, "INVALID_LANE", "WebSocket lane 必须是 control 或 bulk");
        if (lane === "control") this.auth.setShareVersion(session, body.shareVersion === 1 ? 1 : 0);
        const issued = this.auth.issueWsTicket(session, lane);
        sendJson(res, 200, { ok: true, ...issued });
        return;
      }

      const shareAction = /^\/api\/v1\/shares\/(create|inspect|redeem|revoke|list|bot-deleted)$/.exec(url.pathname)?.[1];
      if (shareAction && method === (shareAction === "list" ? "GET" : "POST")) {
        this.shares.assertEnabled();
        const result = await this.handleShare(req, session, shareAction);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === "GET" && url.pathname === "/api/v1/devices") {
        const devices = this.auth.listDevices(session.accountId);
        sendJson(res, 200, {
          ok: true,
          account: { id: session.accountId, email: session.email },
          devices,
        });
        return;
      }

      const renameMatch = /^\/api\/v1\/devices\/([^/]+)\/rename$/.exec(url.pathname);
      if (method === "POST" && renameMatch) {
        const targetHostId = decodeURIComponent(renameMatch[1]!);
        const body = await readJsonBody(req);
        const label = requireString(body, "label");
        const device = this.auth.renameDevice(session.accountId, targetHostId, label);
        this.broadcastDirectory(session.accountId);
        sendJson(res, 200, { ok: true, device });
        return;
      }

      const revokeMatch = /^\/api\/v1\/devices\/([^/]+)\/revoke$/.exec(url.pathname);
      if (method === "POST" && revokeMatch) {
        const targetHostId = decodeURIComponent(revokeMatch[1]!);
        const device = this.auth.revokeDevice(session.accountId, targetHostId);
        this.disconnectHost(targetHostId, 4401, "TOKEN_REVOKED");
        this.broadcastDirectory(session.accountId);
        sendJson(res, 200, { ok: true, device });
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/leases/register") {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.bots)) {
          throw new CoordinatorError(400, "INVALID_FIELD", "bots 必须是数组");
        }
        const items: LeaseRegistrationItem[] = body.bots.map((raw) => {
          if (!isRecord(raw) || typeof raw.botId !== "string" || typeof raw.ownerEpoch !== "number" ||
              typeof raw.migratable !== "boolean" ||
              (raw.placement !== "active" && raw.placement !== "migrating_out" && raw.placement !== "archived_out")) {
            throw new CoordinatorError(400, "INVALID_LEASE_ITEM", "Bot 租约条目格式无效");
          }
          return {
            botId: raw.botId,
            ownerEpoch: raw.ownerEpoch,
            migratable: raw.migratable,
            placement: raw.placement,
            ...(typeof raw.activeMigrationId === "string" ? { activeMigrationId: raw.activeMigrationId } : {}),
          };
        });
        const results = this.leases.registerBotLeases(session.accountId, session.hostId, items);
        this.broadcastDirectory(session.accountId);
        sendJson(res, 200, { ok: true, results });
        return;
      }

      if (method === "GET" && url.pathname === "/api/v1/leases") {
        sendJson(res, 200, {
          ok: true,
          leases: this.leases.queryLeases(session.accountId),
          devices: this.auth.listDevices(session.accountId),
        });
        return;
      }

      const leaseMatch = /^\/api\/v1\/leases\/([^/]+)$/.exec(url.pathname);
      if (method === "GET" && leaseMatch) {
        const botId = decodeURIComponent(leaseMatch[1]!);
        sendJson(res, 200, { ok: true, lease: this.leases.queryLease(session.accountId, botId) });
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/migrations/freeze") {
        const body = await readJsonBody(req);
        const result = this.leases.registerFreeze({
          accountId: session.accountId,
          callerHostId: session.hostId,
          migrationId: requireString(body, "migrationId"),
          botId: requireString(body, "botId"),
          fromHostId: requireString(body, "fromHostId"),
          toHostId: requireString(body, "toHostId"),
          expectedEpoch: Number(body.expectedEpoch),
          inFlightCount: Number(body.inFlightCount),
        });
        if (!result.ok) {
          sendJson(res, result.code === "CAS_CONFLICT" || result.code === "ALREADY_COMMITTED" ? 409 : 400, result);
          return;
        }
        this.broadcastDirectory(session.accountId);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/migrations/commit") {
        const body = await readJsonBody(req);
        const result = this.leases.commitCutover({
          accountId: session.accountId,
          callerHostId: session.hostId,
          migrationId: requireString(body, "migrationId"),
          botId: requireString(body, "botId"),
          fromHostId: requireString(body, "fromHostId"),
          toHostId: requireString(body, "toHostId"),
          expectedEpoch: Number(body.expectedEpoch),
        });
        if (!result.ok) {
          sendJson(res, result.code === "CAS_CONFLICT" || result.code === "MIGRATION_ABORTED" ? 409 : 400, result);
          return;
        }
        this.broadcastAccountControl(session.accountId, {
          type: "lease.changed",
          botId: result.lease.botId,
          lease: result.lease,
          cutoverReceipt: result.cutoverReceipt,
        });
        this.broadcastDirectory(session.accountId);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/migrations/abort") {
        const body = await readJsonBody(req);
        const result = this.leases.abortMigration({
          accountId: session.accountId,
          callerHostId: session.hostId,
          migrationId: requireString(body, "migrationId"),
          botId: requireString(body, "botId"),
          fromHostId: requireString(body, "fromHostId"),
          expectedEpoch: Number(body.expectedEpoch),
        });
        if (!result.ok) {
          sendJson(res, result.code === "ALREADY_COMMITTED" || result.code === "CAS_CONFLICT" ? 409 : 400, result);
          return;
        }
        this.broadcastDirectory(session.accountId);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && url.pathname === "/api/v1/migrations/force-takeover") {
        const body = await readJsonBody(req);
        const result = this.leases.forceTakeoverOffline(session.accountId, requireString(body, "botId"));
        sendJson(res, 409, result);
        return;
      }

      if (method === "GET" && url.pathname === "/api/v1/metrics") {
        sendJson(res, 200, { ok: true, metrics: this.getMetrics() });
        return;
      }

      sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: "未知接口" });
    } catch (error) {
      if (error instanceof CoordinatorError) {
        sendJson(res, error.status, {
          ok: false,
          code: error.code,
          message: error.message,
          ...(error.details ? error.details : {}),
        });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        code: "INTERNAL_ERROR",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleShare(req: IncomingMessage, session: AuthenticatedSession, action: string) {
    if (action === "list") return this.shares.list(session.accountId);
    const body = await readJsonBody(req);
    // The session may have been revoked while the body was still arriving.
    this.auth.authenticateBearer(req.headers.authorization);
    if (action === "create") {
      if (!isRecord(body.card)) throw new CoordinatorError(400, "SHARE_CARD_INVALID", "Bot 分享卡片无效");
      const rawCard = body.card as Record<string, unknown>;
      const readCardField = (key: string, max: number) => {
        const value = requireString(rawCard, key);
        if (value.length > max) throw new CoordinatorError(400, "SHARE_CARD_INVALID", "Bot 分享卡片无效");
        return value;
      };
      const readOptionalEnum = (key: string, allowed: ReadonlySet<string>) => {
        const raw = rawCard[key];
        if (raw === undefined) return undefined;
        if (typeof raw !== "string" || !allowed.has(raw)) {
          throw new CoordinatorError(400, "SHARE_CARD_INVALID", "Bot 分享卡片无效");
        }
        return raw;
      };
      const avatarExpression = readOptionalEnum("avatarExpression", SHARE_BLOUB_EXPRESSIONS);
      const avatarMaterial = readOptionalEnum("avatarMaterial", SHARE_BLOUB_MATERIALS);
      const avatarView = readOptionalEnum("avatarView", SHARE_BLOUB_VIEWS);
      const card = {
        botId: readCardField("botId", 512),
        name: readCardField("name", 256),
        shape: readCardField("shape", 64),
        color: readCardField("color", 64),
        ...(avatarExpression !== undefined ? { avatarExpression } : {}),
        ...(avatarMaterial !== undefined ? { avatarMaterial } : {}),
        ...(avatarView !== undefined ? { avatarView } : {}),
        ownerName: readCardField("ownerName", 64),
        hostLabel: readCardField("hostLabel", 256),
      };
      return this.shares.create(session, { card, ownerEpoch: typeof body.ownerEpoch === "number" ? body.ownerEpoch : -1,
        serviceTag: requireString(body, "serviceTag"), secretHash: requireString(body, "secretHash"), cardSignature: requireString(body, "cardSignature") });
    }
    if (action === "revoke") {
      const { grant, changed } = this.shares.revoke(session.accountId, requireString(body, "grantId"));
      if (changed) this.broadcastShareRevoked(grant);
      return { grant };
    }
    if (action === "bot-deleted") {
      const grants = this.shares.botDeleted(session, requireString(body, "botId"), typeof body.ownerEpoch === "number" ? body.ownerEpoch : -1);
      for (const grant of grants) this.broadcastShareRevoked(grant);
      return {};
    }
    const address = req.socket.remoteAddress ?? "unknown";
    const inviteId = requireString(body, "inviteId"), secret = requireString(body, "secret");
    if (action === "inspect") return { preview: this.shares.inspect(session, address, inviteId, secret) };
    const result = this.shares.redeem(session, address, inviteId, secret, requireString(body, "hostKeyFp"));
    this.broadcastShareDirectory(result.grant.ownerAccountId);
    this.broadcastShareDirectory(result.grant.guestAccountId);
    return result;
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    try {
      const url = new URL(req.url ?? "/", this.baseUrl);
      const lane: LaneName | undefined = url.pathname === "/ws/v1/control"
        ? "control"
        : url.pathname === "/ws/v1/bulk"
          ? "bulk"
          : undefined;
      if (!lane) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      const ticket = url.searchParams.get("ticket") ?? "";
      const entry = this.auth.consumeWsTicket(ticket, lane);
      const wss = lane === "control" ? this.controlWss : this.bulkWss;
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.attachClient({
          tokenHash: entry.tokenHash,
          accountId: entry.accountId,
          hostId: entry.hostId,
          deviceId: entry.deviceId,
          lane,
          socket: ws,
          alive: true,
        });
      });
    } catch (error) {
      const status = error instanceof CoordinatorError && error.status === 401 ? "401 Unauthorized" : "403 Forbidden";
      socket.write(`HTTP/1.1 ${status}\r\n\r\n`);
      socket.destroy();
    }
  }

  private attachClient(conn: ClientConn) {
    const map = conn.lane === "control" ? this.controlSockets : this.bulkSockets;
    let set = map.get(conn.hostId);
    if (!set) {
      set = new Set();
      map.set(conn.hostId, set);
    }
    set.add(conn);

    if (conn.lane === "control") {
      let acctSet = this.controlByAccount.get(conn.accountId);
      if (!acctSet) {
        acctSet = new Set();
        this.controlByAccount.set(conn.accountId, acctSet);
      }
      acctSet.add(conn);
      this.auth.setDeviceOnline(conn.accountId, conn.hostId, true);
      this.broadcastDirectory(conn.accountId);
      if (this.shares.singleAccount) this.sendShareDirectory(conn);
    }

    conn.socket.on("pong", () => {
      conn.alive = true;
    });

    conn.socket.on("message", (raw, isBinary) => {
      conn.alive = true;
      if (conn.lane === "control") {
        this.onControlMessage(conn, raw, isBinary);
      } else {
        this.onBulkMessage(conn, raw, isBinary);
      }
    });

    conn.socket.on("close", () => {
      const bucket = map.get(conn.hostId);
      if (bucket) {
        bucket.delete(conn);
        if (bucket.size === 0) map.delete(conn.hostId);
      }
      if (conn.lane === "control") {
        const acctSet = this.controlByAccount.get(conn.accountId);
        if (acctSet) {
          acctSet.delete(conn);
          if (acctSet.size === 0) this.controlByAccount.delete(conn.accountId);
        }
        if (!bucket || ![...bucket].some((c) => c.accountId === conn.accountId)) {
          this.auth.setDeviceOnline(conn.accountId, conn.hostId, false);
          this.broadcastDirectory(conn.accountId);
        }
      }
    });

    conn.socket.on("error", () => {
      // Socket close handler will clean up.
    });
  }

  private onControlMessage(conn: ClientConn, raw: RawData, isBinary: boolean) {
    const buf = rawToBuffer(raw);
    this.controlRxBytes += buf.length;
    this.controlRxFrames += 1;
    if (isBinary) {
      this.sendControl(conn, { type: "relay.error", code: "CONTROL_REQUIRES_JSON", message: "控制通道不接收二进制大帧" });
      return;
    }
    const device = this.auth.getDevice(conn.accountId, conn.hostId);
    if (!device || device.revokedAt !== undefined) {
      conn.socket.close(4401, "TOKEN_REVOKED");
      return;
    }
    let msg: unknown;
    try {
      msg = JSON.parse(buf.toString("utf8"));
    } catch {
      this.sendControl(conn, { type: "relay.error", code: "INVALID_JSON" });
      return;
    }
    if (!isRecord(msg) || typeof msg.type !== "string") return;

    this.auth.touchDevice(conn.accountId, conn.hostId);


    if (msg.type === "ping") {
      this.sendControl(conn, {
        type: "pong",
        ...(typeof msg.ts === "number" ? { ts: msg.ts } : {}),
        serverTime: Date.now(),
      });
      return;
    }

    if (msg.type === "directory.sync") {
      this.sendControl(conn, {
        type: "directory.state",
        devices: this.auth.listDevices(conn.accountId),
        leases: this.leases.queryLeases(conn.accountId),
      });
      this.sendShareDirectory(conn);
      return;
    }

    if (msg.type === "relay") {
      const requestId = typeof msg.requestId === "string" ? msg.requestId : undefined;
      const declaredFrom = typeof msg.fromHostId === "string" ? msg.fromHostId : undefined;
      const toHostId = typeof msg.toHostId === "string" ? msg.toHostId : undefined;
      if (declaredFrom !== conn.hostId) {
        this.sendControl(conn, {
          type: "relay.error",
          code: "SPOOFED_SOURCE_HOST",
          message: "发送方身份与设备通道不匹配",
          ...(requestId ? { requestId } : {}),
        });
        return;
      }
      if (!toHostId) {
        this.sendControl(conn, {
          type: "relay.error",
          code: "MISSING_TARGET_HOST",
          ...(requestId ? { requestId } : {}),
        });
        return;
      }
      const grantId = typeof msg.grantId === "string" ? msg.grantId : undefined;
      const targetDevice = grantId ? this.shares.route(grantId, device, toHostId) : this.auth.getDevice(conn.accountId, toHostId);
      if (grantId && (!isRecord(msg.envelope) || msg.envelope.grantId !== grantId || msg.envelope.accountId !== conn.accountId)) return;
      if (!targetDevice) {
        this.sendControl(conn, {
          type: "relay.error",
          code: grantId ? "SHARE_UNAVAILABLE" : "CROSS_ACCOUNT_FORBIDDEN",
          message: grantId ? "共享已停止或当前不可用" : "目标设备不属于当前账号",
          toHostId,
          ...(requestId ? { requestId } : {}),
        });
        return;
      }
      if (targetDevice.revokedAt !== undefined) {
        this.sendControl(conn, {
          type: "relay.error",
          code: "TARGET_REVOKED",
          toHostId,
          ...(requestId ? { requestId } : {}),
        });
        return;
      }
      const activeTarget = this.latestOpenLane("control", targetDevice.accountId, toHostId);
      if (!activeTarget) {
        this.sendControl(conn, {
          type: "relay.error",
          code: "TARGET_OFFLINE",
          message: "目标设备当前离线",
          toHostId,
          ...(requestId ? { requestId } : {}),
        });
        return;
      }
      this.sendControl(activeTarget, {
        type: "relay",
        fromHostId: conn.hostId,
        toHostId,
        ...(grantId ? { grantId, fromAccountId: conn.accountId } : {}),
        envelope: msg.envelope,
      });
    }
  }

  private onBulkMessage(conn: ClientConn, raw: RawData, isBinary: boolean) {
    const buf = rawToBuffer(raw);
    this.bulkRxBytes += buf.length;
    this.bulkRxFrames += 1;

    const device = this.auth.getDevice(conn.accountId, conn.hostId);
    if (!device || device.revokedAt !== undefined) {
      conn.socket.close(4401, "TOKEN_REVOKED");
      return;
    }

    if (!isBinary) {
      let msg: unknown;
      try {
        msg = JSON.parse(buf.toString("utf8"));
      } catch {
        return;
      }
      if (isRecord(msg) && msg.type === "ping") {
        const text = JSON.stringify({ type: "pong", ...(typeof msg.ts === "number" ? { ts: msg.ts } : {}) });
        this.sendBulkText(conn, text);
      }
      return;
    }

    const header = parseBulkHeader(buf);
    if (!header) {
      this.sendControlToHost(conn, { type: "bulk.error", code: "INVALID_BULK_FRAME" });
      return;
    }
    if (header.fromHostId !== conn.hostId) {
      this.sendControlToHost(conn, {
        type: "bulk.error",
        code: "SPOOFED_SOURCE_HOST",
        ...(header.streamId ? { streamId: header.streamId } : {}),
      });
      return;
    }
    const grantId = typeof header.fields.grantId === "string" ? header.fields.grantId : undefined;
    if (grantId && (header.fields.accountId !== conn.accountId ||
        (header.fields.channel !== "image" && header.fields.channel !== "preview"))) return;
    if (!grantId && header.fields.fromAccountId !== undefined) return;
    const targetDevice = grantId ? this.shares.route(grantId, device, header.toHostId) : this.auth.getDevice(conn.accountId, header.toHostId);
    if (!targetDevice) {
      this.sendControlToHost(conn, {
        type: "bulk.error",
        code: grantId ? "SHARE_UNAVAILABLE" : "CROSS_ACCOUNT_FORBIDDEN",
        ...(header.streamId ? { streamId: header.streamId } : {}),
      });
      return;
    }
    if (targetDevice.revokedAt !== undefined) {
      this.sendControlToHost(conn, {
        type: "bulk.error",
        code: "TARGET_REVOKED",
        ...(header.streamId ? { streamId: header.streamId } : {}),
      });
      return;
    }
    const activeTarget = this.latestOpenLane("bulk", targetDevice.accountId, header.toHostId);
    if (!activeTarget) {
      this.sendControlToHost(conn, {
        type: "bulk.error",
        code: "TARGET_BULK_OFFLINE",
        toHostId: header.toHostId,
        ...(header.streamId ? { streamId: header.streamId } : {}),
      });
      return;
    }

    if (activeTarget.socket.bufferedAmount > BULK_HIGH_WATER_BYTES) {
      this.bulkThrottleEvents += 1;
      conn.socket.pause();
      setTimeout(() => {
        if (conn.socket.readyState === WebSocket.OPEN) conn.socket.resume();
      }, 25);
    }

    const forwarded = grantId ? sharedBulkFrame(buf, header, conn.accountId, grantId) : buf;
    activeTarget.socket.send(forwarded, { binary: true });
    this.bulkTxBytes += forwarded.length;
    this.bulkTxFrames += 1;
  }

  private sendControl(conn: ClientConn, payload: unknown) {
    if (conn.socket.readyState !== WebSocket.OPEN) return;
    const text = JSON.stringify(payload);
    this.sendControlText(conn, text, Buffer.byteLength(text));
  }

  private sendControlText(conn: ClientConn, text: string, byteLength: number) {
    if (conn.socket.readyState !== WebSocket.OPEN) return;
    this.controlTxBytes += byteLength;
    this.controlTxFrames += 1;
    conn.socket.send(text);
  }

  private sendBulkText(conn: ClientConn, text: string) {
    if (conn.socket.readyState !== WebSocket.OPEN) return;
    this.bulkTxBytes += Buffer.byteLength(text);
    this.bulkTxFrames += 1;
    conn.socket.send(text);
  }

  private latestOpenLane(lane: LaneName, accountId: string, hostId: string): ClientConn | undefined {
    const sockets = (lane === "control" ? this.controlSockets : this.bulkSockets).get(hostId);
    // A reconnect can complete before the old path delivers its close event.
    return sockets && [...sockets].findLast((conn) => conn.accountId === accountId && conn.socket.readyState === WebSocket.OPEN);
  }

  private sendControlToHost(source: ClientConn, payload: unknown) {
    const target = this.latestOpenLane("control", source.accountId, source.hostId);
    if (target) this.sendControl(target, payload);
  }

  private broadcastAccountControl(accountId: string, payload: unknown) {
    const set = this.controlByAccount.get(accountId);
    if (!set || set.size === 0) return;
    const text = JSON.stringify(payload);
    const byteLength = Buffer.byteLength(text);
    for (const conn of set) {
      if (conn.socket.readyState === WebSocket.OPEN) {
        this.sendControlText(conn, text, byteLength);
      }
    }
  }

  private broadcastDirectory(accountId: string) {
    const devices: DeviceInfo[] = this.auth.listDevices(accountId);
    const leases = this.leases.queryLeases(accountId);
    this.broadcastAccountControl(accountId, {
      type: "directory.state",
      devices,
      leases,
    });
    if (!this.shares.singleAccount) {
      this.broadcastShareDirectory(accountId);
      for (const peerAccount of this.shares.relatedAccounts(accountId)) this.broadcastShareDirectory(peerAccount);
    }
  }

  private sendShareDirectory(conn: ClientConn) {
    if (this.auth.getDevice(conn.accountId, conn.hostId)?.shareVersion === 1) {
      this.sendControl(conn, { type: "share.directory", ...this.shares.directory(conn.accountId, conn.hostId) });
    }
  }

  private broadcastShareDirectory(accountId: string) {
    const set = this.controlByAccount.get(accountId);
    if (!set) return;
    for (const conn of set) {
      if (conn.socket.readyState === WebSocket.OPEN) this.sendShareDirectory(conn);
    }
  }

  private broadcastShareRevoked(grant: ShareGrant) {
    const text = JSON.stringify({ type: "share.revoked", grant });
    const byteLength = Buffer.byteLength(text);
    const accounts = grant.ownerAccountId === grant.guestAccountId
      ? [grant.ownerAccountId]
      : [grant.ownerAccountId, grant.guestAccountId];
    for (const accountId of accounts) {
      const set = this.controlByAccount.get(accountId);
      if (!set) continue;
      for (const conn of set) {
        if (this.auth.getDevice(conn.accountId, conn.hostId)?.shareVersion === 1) {
          this.sendControlText(conn, text, byteLength);
        }
      }
    }
    this.broadcastShareDirectory(grant.ownerAccountId);
    this.broadcastShareDirectory(grant.guestAccountId);
  }

  private sweepDeadSockets() {
    for (const map of [this.controlSockets, this.bulkSockets]) {
      for (const set of [...map.values()]) {
        for (const conn of [...set]) {
          if (conn.socket.readyState !== WebSocket.OPEN) continue;
          if (!conn.alive) {
            try {
              conn.socket.terminate();
            } catch {}
            continue;
          }
          conn.alive = false;
          try {
            conn.socket.ping();
          } catch {
            try {
              conn.socket.terminate();
            } catch {}
          }
        }
      }
    }
  }

  private disconnectHost(hostId: string, code: number, reason: string, tokenHash?: string) {
    for (const map of [this.controlSockets, this.bulkSockets]) {
      const set = map.get(hostId);
      if (!set) continue;
      for (const conn of set) {
        if (tokenHash && conn.tokenHash !== tokenHash) continue;
        try {
          conn.socket.close(code, reason);
        } catch {}
      }
      // The close handler removes each socket and broadcasts presence after the last one closes.
    }
  }
}
