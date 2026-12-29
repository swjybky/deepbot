// Loopback HTTP + WebSocket bridge hosting Alma's migrated HerdrService for DeepBot.
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { WebSocketServer } from "ws";
import { MiniExpressApp } from "./shims/express";
import { HerdrHub } from "./alma/electron/herdr/hub";
import { imagePathAllowed, registerHerdrRoutes, handleHerdrSocket } from "./alma/electron/herdr/index";
import { syncPiLiveExtensions } from "./alma/electron/herdr/pi-live";
import { HerdrRpcError } from "./alma/electron/herdr/client";
import type { ProxyEnvProvider } from "./proxy-env";
import { parsePrompt } from "./alma/shared/lib/herdr/prompt";
import { XTERM_CSS, XTERM_JS } from "./generated-terminal-assets";
import { FastLaunchCoordinator } from "./fast-launch";
import { handleWorkspaceWatch } from "./workspace-watch";
import { handleTerminalPty } from "./terminal-pty";
import { registerTerminalRoutes } from "./terminal-routes";
import { registerWorkspaceDockRoutes } from "./workspace-routes";

const activeHubs = new Set<HerdrHub>();
const origHubStart = HerdrHub.prototype.start;
HerdrHub.prototype.start = function patchedStart(this: HerdrHub) {
  activeHubs.add(this);
  return origHubStart.call(this);
};
const origHubStop = HerdrHub.prototype.stop;
HerdrHub.prototype.stop = function patchedStop(this: HerdrHub) {
  activeHubs.delete(this);
  return origHubStop.call(this);
};

export interface HerdrBridgeOptions {
  /** DeepBot data directory (state files live in `<dataDir>/herdr-bridge/`). */
  dataDir: string;
  /** Optional explicit port (default 0 = OS ephemeral port on 127.0.0.1). */
  port?: number;
  /** Dynamic effective proxy env provider for local herdr-core startup and local terminal launches. */
  resolveProxyEnv?: ProxyEnvProvider;
  /** Sync pi/omp live streaming extension (`alma-live.ts`) on startup (default true). */
  piLiveExtensions?: boolean;
  /** Override home directory used for pi/omp live extension sync (defaults to os.homedir()). */
  piLiveHome?: string;
}

export interface HerdrBridgeHandle {
  url: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

function renderTerminalHtml(pane: string, token: string, theme: "light" | "dark"): string {
  const bg = theme === "dark" ? "#16171a" : "#fafafa";
  const fg = theme === "dark" ? "#e4e4e7" : "#18181b";
  const cfg = JSON.stringify({ pane, token, theme }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtmlAttr(pane || "Herdr Terminal")}</title>
<style>
${XTERM_CSS}
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: ${bg}; color: ${fg}; }
#terminal { width: 100%; height: 100%; padding: 10px 14px; box-sizing: border-box; }
#status {
  position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
  background: ${theme === "dark" ? "rgba(22,23,26,0.82)" : "rgba(250,250,250,0.82)"};
  font: 13px/1.4 system-ui, -apple-system, sans-serif; color: #71717a; pointer-events: none; z-index: 10;
}
</style>
</head>
<body>
<div id="terminal"></div>
<div id="status">正在连接终端…</div>
<script>window.__HERDR_CFG__ = ${cfg};</script>
<script>${XTERM_JS}</script>
</body>
</html>`;
}

const HERDR_FILE_IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

const MAX_HERDR_IMAGE_BYTES = 50 * 1024 * 1024;

function collectActiveWorkspaceDirs(): string[] {
  const dirs = new Set<string>();
  for (const hub of activeHubs) {
    const snap = hub.currentSnapshot() as {
      workspaces?: { folder?: unknown; cwd?: unknown; extra_dirs?: unknown }[];
      panes?: { cwd?: unknown; foreground_cwd?: unknown }[];
    } | null | undefined;
    if (!snap) continue;
    for (const ws of snap.workspaces ?? []) {
      if (typeof ws?.folder === "string" && ws.folder.trim()) dirs.add(ws.folder.trim());
      if (typeof ws?.cwd === "string" && ws.cwd.trim()) dirs.add(ws.cwd.trim());
      if (Array.isArray(ws?.extra_dirs)) {
        for (const d of ws.extra_dirs) {
          if (typeof d === "string" && d.trim()) dirs.add(d.trim());
        }
      }
    }
    for (const pane of snap.panes ?? []) {
      if (typeof pane?.cwd === "string" && pane.cwd.trim()) dirs.add(pane.cwd.trim());
      if (typeof pane?.foreground_cwd === "string" && pane.foreground_cwd.trim()) dirs.add(pane.foreground_cwd.trim());
    }
  }
  return [...dirs];
}

function serveHerdrImageFile(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: URL,
  bridgeDataDir: string,
): void {
  let target = parsedUrl.searchParams.get("path") ?? "";
  if (target.startsWith("~/") || target.startsWith("~\\")) {
    target = path.join(os.homedir(), target.slice(2));
  }
  if (!path.isAbsolute(target)) {
    res.statusCode = 400;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("absolute path required");
    return;
  }
  target = path.normalize(target);
  const mime = HERDR_FILE_IMAGE_MIME[path.extname(target).toLowerCase()];
  if (!mime) {
    res.statusCode = 403;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("only images are served");
    return;
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(target);
  } catch {
    res.statusCode = 404;
    res.end();
    return;
  }
  const extraAllowed = [
    path.join(bridgeDataDir, "uploads"),
    "/var/tmp",
    ...collectActiveWorkspaceDirs(),
  ];
  if (!imagePathAllowed(realTarget, os.homedir(), os.tmpdir(), extraAllowed)) {
    res.statusCode = 403;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end("not a place agents keep images");
    return;
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(realTarget);
  } catch {
    res.statusCode = 404;
    res.end();
    return;
  }
  if (!st.isFile() || st.size > MAX_HERDR_IMAGE_BYTES) {
    res.statusCode = 404;
    res.end();
    return;
  }
  res.statusCode = 200;
  res.setHeader("content-type", mime);
  res.setHeader("content-length", st.size);
  res.setHeader("cache-control", "private, max-age=60");
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(realTarget);
  stream.on("error", () => {
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  });
  stream.pipe(res);
}

function isAuthorized(req: IncomingMessage, parsedUrl: URL, token: string): boolean {
  const auth = String(req.headers.authorization ?? "");
  if (auth === `Bearer ${token}`) return true;
  if (parsedUrl.searchParams.get("token") === token) return true;
  return false;
}

async function readJsonBody(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw Object.assign(new Error("payload too large"), { status: 413 });
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeJson(res: ServerResponse, status: number, data: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

async function readJsonOrReplyError(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonBody(req);
  } catch (err) {
    const status = (err as { status?: number })?.status ?? 400;
    writeJson(res, status, { error: { code: "bad_request", message: err instanceof Error ? err.message : String(err) } });
    return null;
  }
}

export async function startHerdrBridge(options: HerdrBridgeOptions): Promise<HerdrBridgeHandle> {
  const bridgeDataDir = path.join(options.dataDir, "herdr-bridge");
  fs.mkdirSync(bridgeDataDir, { recursive: true, mode: 0o700 });

  const token = crypto.randomBytes(24).toString("hex");
  const app = new MiniExpressApp();

  // Mount Alma's full HerdrService & HTTP routes; disable Alma's own skill writes into user agent dirs.
  const herdrService = registerHerdrRoutes(app as never, {
    dataDir: bridgeDataDir,
    agentSkills: () => false,
    herdrEnabled: () => true,
    ...(options.resolveProxyEnv ? { resolveProxyEnv: options.resolveProxyEnv } : {}),
  });
  // Decouple pi/omp real-time streaming extension (alma-live.ts) from Alma skill writes so pi streams every 120ms.
  if (options.piLiveExtensions !== false) {
    try {
      syncPiLiveExtensions(true, options.piLiveHome);
    } catch {}
  }
  registerWorkspaceDockRoutes(app, collectActiveWorkspaceDirs);
  const terminals = registerTerminalRoutes(app, herdrService);

  const fastLaunches = new FastLaunchCoordinator({
    callRpc: (method, params) => app.callJson("POST", "/api/herdr/rpc", { method, params }),
    kickHub: () => {
      for (const hub of activeHubs) {
        try {
          hub.kick();
        } catch {}
      }
    },
  });

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    // CORS headers for loopback requests from NSH / WebView
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (!isAuthorized(req, parsedUrl, token)) {
      res.statusCode = 401;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: { code: "unauthorized", message: "invalid bridge token" } }));
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/herdr/snapshot") {
      const hub = [...activeHubs][0];
      if (!hub) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ online: false, offline_reason: "Herdr hub 未启动", snapshot: null }));
        return;
      }
      if (parsedUrl.searchParams.get("refresh") === "1") {
        const internalHub = hub as unknown as { refresh?: () => Promise<void> };
        if (typeof internalHub.refresh === "function") {
          await internalHub.refresh().catch(() => {});
        } else {
          hub.kick();
        }
      }
      res.statusCode = 200;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          online: hub.isOnline(),
          ...(hub.whyOffline() ? { offline_reason: hub.whyOffline() } : {}),
          snapshot: hub.currentSnapshot() ?? null,
        }),
      );
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/api/herdr/prompt") {
      const pane = (parsedUrl.searchParams.get("pane") ?? "").trim();
      if (!pane) {
        res.statusCode = 400;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ prompt: null, error: "pane required" }));
        return;
      }
      try {
        const addr = server.address();
        const selfPort = typeof addr === "object" && addr ? addr.port : 0;
        const rpcRes = await fetch(`http://127.0.0.1:${selfPort}/api/herdr/rpc`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ method: "pane.read", params: { pane_id: pane, source: "visible", format: "text" } }),
        });
        const rpcJson = (await rpcRes.json()) as { result?: { read?: { text?: string } } };
        const text = typeof rpcJson?.result?.read?.text === "string" ? rpcJson.result.read.text : "";
        const prompt = text ? parsePrompt(text) : null;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ prompt }));
      } catch (err) {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(JSON.stringify({ prompt: null, error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && parsedUrl.pathname === "/api/herdr/file") {
      serveHerdrImageFile(req, res, parsedUrl, bridgeDataDir);
      return;
    }

    const dispatchOrNotFound = async (preParsedBody?: unknown) => {
      const handled = await app.dispatch(req, res, parsedUrl, preParsedBody);
      if (!handled && !res.headersSent) {
        writeJson(res, 404, { error: { code: "not_found", message: `unknown route: ${parsedUrl.pathname}` } });
      }
    };

    if (req.method === "GET" && parsedUrl.pathname === "/api/herdr/launch-status") {
      const pane = (parsedUrl.searchParams.get("pane") ?? "").trim();
      writeJson(res, 200, fastLaunches.statusForPane(pane));
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/api/herdr/launch") {
      const body = await readJsonOrReplyError(req, res);
      if (!body) return;
      if (body.fast_open === true && typeof body.agent === "string" && body.agent.trim() === "pi") {
        const out = await fastLaunches.launch(body);
        writeJson(res, out.status, out.body);
        return;
      }
      await dispatchOrNotFound(body);
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/api/herdr/rpc") {
      const body = await readJsonOrReplyError(req, res);
      if (!body) return;
      const rpcMethod = typeof body.method === "string" ? body.method : "";
      const rpcParams = body.params && typeof body.params === "object" && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};
      const target = typeof rpcParams.target === "string" ? rpcParams.target.trim() : "";
      if (rpcMethod === "agent.prompt" && target && fastLaunches.shouldCoordinatePrompt(target)) {
        const out = await fastLaunches.coordinatePrompt(rpcParams);
        writeJson(res, out.status, out.body);
        return;
      }
      await dispatchOrNotFound(body);
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/api/herdr/local-shell") {
      const body = await readJsonOrReplyError(req, res);
      if (!body) return;
      if (
        (typeof body.on === "string" && body.on.trim()) ||
        (typeof body.machine === "string" && body.machine.trim())
      ) {
        writeJson(res, 400, {
          error: { code: "bad_request", message: "local-shell endpoint does not accept remote machine targets" },
        });
        return;
      }
      const core = herdrService?.core;
      if (!core) {
        writeJson(res, 503, { error: { code: "herdr_unavailable", message: "herdr-core is not running" } });
        return;
      }
      const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined;
      let labels: Record<string, string> | undefined;
      if (body.labels && typeof body.labels === "object" && !Array.isArray(body.labels)) {
        const parsedLabels: Record<string, string> = {};
        for (const [k, v] of Object.entries(body.labels as Record<string, unknown>)) {
          if (typeof v === "string") parsedLabels[k] = v;
        }
        if (Object.keys(parsedLabels).length > 0) labels = parsedLabels;
      }
      try {
        const term = await core.runLocalShell({
          ...(cwd ? { cwd } : {}),
          ...(labels ? { labels } : {}),
          keep: body.keep !== false,
          noParent: body.no_parent !== false,
          outliveParent: body.outlive_parent !== false,
        });
        writeJson(res, 200, { address: term.address });
      } catch (err) {
        const code = err instanceof HerdrRpcError ? err.code : "error";
        const status = code === "herdr_unavailable" ? 503 : 500;
        writeJson(res, status, { error: { code, message: err instanceof Error ? err.message : String(err) } });
      }
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/api/herdr/close") {
      const body = await readJsonOrReplyError(req, res);
      if (!body) return;
      const pane = typeof body.pane === "string" ? body.pane.trim() : "";
      if (pane) fastLaunches.cancelPane(pane);
      await dispatchOrNotFound(body);
      return;
    }

    if (req.method === "GET" && parsedUrl.pathname === "/terminal") {
      const pane = parsedUrl.searchParams.get("pane") ?? "";
      const theme = parsedUrl.searchParams.get("theme") === "dark" ? "dark" : "light";
      res.statusCode = 200;
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(renderTerminalHtml(pane, token, theme));
      return;
    }

    await dispatchOrNotFound();
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (!isAuthorized(req, parsedUrl, token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    if (
      parsedUrl.pathname !== "/ws/herdr" &&
      parsedUrl.pathname !== "/ws/herdr/chat" &&
      parsedUrl.pathname !== "/ws/herdr/workspace" &&
      parsedUrl.pathname !== "/ws/herdr/pty" &&
      parsedUrl.pathname !== "/ws/herdr/screen"
    ) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (parsedUrl.pathname === "/ws/herdr/pty") return handleTerminalPty(ws, parsedUrl, herdrService);
      if (parsedUrl.pathname === "/ws/herdr/workspace") {
        void handleWorkspaceWatch(ws, parsedUrl, collectActiveWorkspaceDirs);
        return;
      }
      handleHerdrSocket(ws as never, parsedUrl);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    token,
    port,
    async close() {
      fastLaunches.dispose();
      await terminals.dispose();
      for (const hub of [...activeHubs]) {
        try {
          hub.stop();
        } catch {}
      }
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {}
      }
      await new Promise<void>((resolve) => {
        try {
          wss.close(() => resolve());
        } catch {
          resolve();
        }
      });
      await new Promise<void>((resolve) => {
        try {
          server.closeAllConnections?.();
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    },
  };
}
