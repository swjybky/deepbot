import { randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { open } from "node:fs/promises";
import { createServer, Server } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { isSafePathSegment } from "./alma/electron/pathContainment.ts";
import type { MiniExpressApp } from "./shims/express.ts";
import { workspaceRoot, type WorkspaceRoots } from "./workspace-files.ts";

// Never turn the preview into a generic workspace read API (JSON credentials, source maps, etc.).
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm",
  ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".ico": "image/x-icon", ".avif": "image/avif",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".webm": "video/webm", ".mp4": "video/mp4",
};
const idleMs = 2 * 60 * 60 * 1000;
const maxHosts = 16;

async function asset(root: string, segments: string[]) {
  if (!segments.every(s => isSafePathSegment(s) && !s.startsWith(".") && !s.includes(":"))) {
    throw new Error("不允许预览此路径");
  }
  const full = path.join(root, ...segments);
  const mime = types[path.extname(full).toLowerCase()];
  if (!mime || fs.realpathSync.native(full) !== full) throw new Error("不允许预览此资源");
  const file = await open(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    // Recheck the opened identity in case an ancestor was swapped while open was pending.
    const entry = fs.lstatSync(full);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 * 1024 * 1024 ||
        stat.dev !== entry.dev || stat.ino !== entry.ino || fs.realpathSync.native(full) !== full) {
      throw new Error("只能预览 32 MB 以内的普通文件");
    }
    return { file, mime, size: stat.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function registerWorkspacePreview(app: MiniExpressApp, roots: WorkspaceRoots) {
  // Keep untrusted page scripts off the authenticated bridge origin and off other workspaces' origins.
  const hosts = new Map<string, ReturnType<typeof start>>();
  function start(cwd: string, root: string) {
    const prefix = "/preview/" + randomBytes(16).toString("hex") + "/";
    let host = "";
    const server = createServer(async (req, res) => {
      try {
        const raw = req.url?.split("?", 1)[0];
        if (req.headers.host !== host || !raw?.startsWith(prefix) ||
            (req.method !== "GET" && req.method !== "HEAD") || workspaceRoot(cwd, roots) !== root) {
          res.writeHead(404).end();
          return;
        }
        const { file, mime, size } = await asset(root, raw.slice(prefix.length).split("/").map(decodeURIComponent));
        try {
          timer.refresh();
          res.writeHead(200, {
            "Content-Type": mime, "Content-Length": size, "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
            "Content-Security-Policy": "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; worker-src 'none'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'",
          });
          if (req.method === "HEAD" || !size) return res.end();
          await pipeline(file.createReadStream({ autoClose: false, end: size - 1 }), res);
        } finally {
          await file.close();
        }
      } catch {
        if (!res.headersSent) res.writeHead(404).end();
        else res.destroy();
      }
    });
    function close() {
      clearTimeout(timer);
      hosts.delete(cwd);
      server.close();
      server.closeAllConnections();
    }
    const timer = setTimeout(close, idleMs).unref();
    server.maxConnections = 32;
    server.listen(0, "127.0.0.1").unref();
    const base = once(server, "listening").then(() => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("预览服务未启动");
      host = "127.0.0.1:" + address.port;
      return "http://" + host + prefix;
    }).catch(error => { close(); throw error; });
    return { base, root, close };
  }

  const dispose = () => { for (const host of hosts.values()) host.close(); };
  let listening = false;
  app.post("/api/herdr/workspace/preview-html", async (req, res) => {
    const { cwd, path: rel } = (req.body ?? {}) as { cwd?: unknown; path?: unknown };
    if (typeof cwd !== "string" || typeof rel !== "string" || !/\.html?$/i.test(rel)) {
      return res.status(400).json({ error: "请选择工作区内的 HTML 文件" });
    }
    try {
      const root = workspaceRoot(cwd, roots);
      const parts = rel.split("/");
      const { file } = await asset(root, parts);
      await file.close();
      const socket = req.rawReq?.socket;
      if (!listening && socket && "server" in socket && socket.server instanceof Server) {
        socket.server.once("close", dispose);
        listening = true;
      }
      let entry = hosts.get(cwd);
      if (!entry || entry.root !== root) {
        entry?.close();
        if (hosts.size >= maxHosts) hosts.values().next().value?.close();
        entry = start(cwd, root);
        hosts.set(cwd, entry);
      }
      return res.json({ url: await entry.base + parts.map(encodeURIComponent).join("/") });
    } catch {
      return res.status(403).json({ error: "无法预览，请确认文件位于当前工作区、不是链接且不超过 32 MB" });
    }
  });
  return dispose;
}
