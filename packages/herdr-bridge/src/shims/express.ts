// Tiny pure node:http router matching the Express subset Alma's registerHerdrRoutes uses.
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";

export interface Request {
  method: string;
  url: string;
  path: string;
  query: Record<string, string | string[] | undefined>;
  params: Record<string, string>;
  headers: IncomingMessage["headers"];
  body: unknown;
  rawReq: IncomingMessage;
}

export interface Response {
  statusCode: number;
  headersSent: boolean;
  status(code: number): Response;
  setHeader(name: string, value: string | number | readonly string[]): Response;
  type(mime: string): Response;
  json(data: unknown): Response;
  send(data: unknown): Response;
  sendFile(filePath: string, opts?: { dotfiles?: string; headers?: Record<string, string> }): void;
  end(data?: string | Buffer): void;
}

type Handler = (req: Request, res: Response, next?: () => void) => unknown;

interface CompiledRoute {
  method: string;
  pattern: string;
  regex: RegExp;
  paramNames: string[];
  rawLimit: number | null;
  handler: Handler;
}

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".pdf": "application/pdf",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const RAW_MARKER = Symbol("raw");

function parseLimit(limit: string | number | undefined): number {
  if (typeof limit === "number") return limit;
  if (typeof limit !== "string") return 4 * 1024 * 1024;
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(limit.trim());
  if (!m) return 4 * 1024 * 1024;
  const n = Number.parseFloat(m[1]!);
  const unit = (m[2] ?? "b").toLowerCase();
  if (unit === "kb") return Math.floor(n * 1024);
  if (unit === "mb") return Math.floor(n * 1024 * 1024);
  if (unit === "gb") return Math.floor(n * 1024 * 1024 * 1024);
  return Math.floor(n);
}

function compilePath(pattern: string): { regex: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const escaped = pattern
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        paramNames.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { regex: new RegExp(`^${escaped}$`), paramNames };
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw Object.assign(new Error("payload too large"), { status: 413 });
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export class MiniExpressApp {
  private readonly routes: CompiledRoute[] = [];

  private register(method: string, pattern: string, handlers: Handler[]): this {
    const { regex, paramNames } = compilePath(pattern);
    let rawLimit: number | null = null;
    for (const h of handlers) {
      const marker = (h as unknown as Record<symbol, number | undefined>)[RAW_MARKER];
      if (typeof marker === "number") rawLimit = marker;
    }
    const handler = handlers[handlers.length - 1]!;
    this.routes.push({ method, pattern, regex, paramNames, rawLimit, handler });
    return this;
  }

  get(pattern: string, ...handlers: Handler[]): this {
    return this.register("GET", pattern, handlers);
  }
  post(pattern: string, ...handlers: Handler[]): this {
    return this.register("POST", pattern, handlers);
  }
  put(pattern: string, ...handlers: Handler[]): this {
    return this.register("PUT", pattern, handlers);
  }
  delete(pattern: string, ...handlers: Handler[]): this {
    return this.register("DELETE", pattern, handlers);
  }
  patch(pattern: string, ...handlers: Handler[]): this {
    return this.register("PATCH", pattern, handlers);
  }

  async callJson(
    method: string,
    pathname: string,
    body?: unknown,
    query: Record<string, string | string[] | undefined> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const upper = method.toUpperCase();
    let matched: CompiledRoute | null = null;
    let matchArr: RegExpExecArray | null = null;
    for (const r of this.routes) {
      if (r.method !== upper) continue;
      const m = r.regex.exec(pathname);
      if (m) {
        matched = r;
        matchArr = m;
        break;
      }
    }
    if (!matched || !matchArr) {
      return { status: 404, body: { error: { code: "not_found", message: `unknown route: ${pathname}` } } };
    }

    const params: Record<string, string> = {};
    for (let i = 0; i < matched.paramNames.length; i++) {
      try {
        params[matched.paramNames[i]!] = decodeURIComponent(matchArr[i + 1] ?? "");
      } catch {
        params[matched.paramNames[i]!] = matchArr[i + 1] ?? "";
      }
    }

    let statusCode = 200;
    let headersSent = false;
    let payload: unknown = {};
    const req: Request = {
      method: upper,
      url: pathname,
      path: pathname,
      query,
      params,
      headers: { "content-type": "application/json" },
      body: body ?? {},
      rawReq: null as unknown as IncomingMessage,
    };
    const res: Response = {
      get statusCode() {
        return statusCode;
      },
      set statusCode(code: number) {
        statusCode = code;
      },
      get headersSent() {
        return headersSent;
      },
      status(code: number) {
        statusCode = code;
        return res;
      },
      setHeader() {
        return res;
      },
      type() {
        return res;
      },
      json(data: unknown) {
        headersSent = true;
        payload = data;
        return res;
      },
      send(data: unknown) {
        headersSent = true;
        payload = data;
        return res;
      },
      sendFile() {
        headersSent = true;
      },
      end(data?: string | Buffer) {
        headersSent = true;
        if (data !== undefined) {
          const text = Buffer.isBuffer(data) ? data.toString("utf8") : data;
          try {
            payload = JSON.parse(text);
          } catch {
            payload = { value: text };
          }
        }
      },
    };

    try {
      await matched.handler(req, res);
    } catch (err) {
      if (!headersSent) {
        return {
          status: 500,
          body: { error: { code: "internal", message: err instanceof Error ? err.message : String(err) } },
        };
      }
    }

    const normalized =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : { value: payload };
    return { status: statusCode, body: normalized };
  }

  async dispatch(
    rawReq: IncomingMessage,
    rawRes: ServerResponse,
    parsedUrl: URL,
    preParsedBody?: unknown,
  ): Promise<boolean> {
    const method = (rawReq.method ?? "GET").toUpperCase();
    const pathname = parsedUrl.pathname;
    let matched: CompiledRoute | null = null;
    let matchArr: RegExpExecArray | null = null;
    for (const r of this.routes) {
      if (r.method !== method && !(method === "HEAD" && r.method === "GET")) continue;
      const m = r.regex.exec(pathname);
      if (m) {
        matched = r;
        matchArr = m;
        break;
      }
    }
    if (!matched || !matchArr) return false;

    const params: Record<string, string> = {};
    for (let i = 0; i < matched.paramNames.length; i++) {
      try {
        params[matched.paramNames[i]!] = decodeURIComponent(matchArr[i + 1] ?? "");
      } catch {
        params[matched.paramNames[i]!] = matchArr[i + 1] ?? "";
      }
    }

    const query: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) {
      const prev = query[k];
      if (prev === undefined) query[k] = v;
      else if (Array.isArray(prev)) prev.push(v);
      else query[k] = [prev, v];
    }

    let body: unknown = undefined;
    if (preParsedBody !== undefined) {
      body = preParsedBody;
    } else if (method !== "GET" && method !== "HEAD") {
      try {
        if (matched.rawLimit !== null) {
          body = await readBody(rawReq, matched.rawLimit);
        } else {
          const buf = await readBody(rawReq, 8 * 1024 * 1024);
          if (buf.length > 0) {
            const ct = String(rawReq.headers["content-type"] ?? "");
            if (ct.includes("application/json") || buf[0] === 0x7b || buf[0] === 0x5b) {
              try {
                body = JSON.parse(buf.toString("utf8"));
              } catch {
                body = {};
              }
            } else {
              body = buf.toString("utf8");
            }
          } else {
            body = {};
          }
        }
      } catch (err) {
        const status = (err as { status?: number })?.status ?? 400;
        rawRes.statusCode = status;
        rawRes.setHeader("content-type", "application/json; charset=utf-8");
        rawRes.end(JSON.stringify({ error: { code: "bad_request", message: err instanceof Error ? err.message : String(err) } }));
        return true;
      }
    }

    const req: Request = {
      method,
      url: rawReq.url ?? "/",
      path: pathname,
      query,
      params,
      headers: rawReq.headers,
      body,
      rawReq,
    };

    // Decorate rawRes directly (matching Express) so Writable streams like fs.createReadStream().pipe(res) work.
    const res = rawRes as unknown as Response;
    res.status = (code: number) => {
      rawRes.statusCode = code;
      return res;
    };
    res.type = (mime: string) => {
      rawRes.setHeader("content-type", mime);
      return res;
    };
    res.json = (data: unknown) => {
      if (!rawRes.headersSent) {
        rawRes.setHeader("content-type", "application/json; charset=utf-8");
      }
      rawRes.end(JSON.stringify(data));
      return res;
    };
    res.send = (data: unknown) => {
      if (Buffer.isBuffer(data)) {
        rawRes.end(data);
      } else if (typeof data === "string") {
        rawRes.end(data);
      } else {
        res.json(data);
      }
      return res;
    };
    res.sendFile = (filePath: string, opts?: { dotfiles?: string; headers?: Record<string, string> }) => {
      try {
        const st = fs.statSync(filePath);
        if (!st.isFile()) {
          rawRes.statusCode = 404;
          rawRes.end();
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        if (opts?.headers) {
          for (const [k, v] of Object.entries(opts.headers)) {
            rawRes.setHeader(k, v);
          }
        }
        if (!rawRes.getHeader("content-type")) {
          rawRes.setHeader("content-type", MIME_BY_EXT[ext] ?? "application/octet-stream");
        }
        rawRes.setHeader("content-length", st.size);
        if (method === "HEAD") {
          rawRes.end();
          return;
        }
        rawRes.end(fs.readFileSync(filePath));
      } catch {
        rawRes.statusCode = 404;
        rawRes.end();
      }
    };

    try {
      await matched.handler(req, res);
    } catch (err) {
      if (!rawRes.headersSent) {
        rawRes.statusCode = 500;
        res.json({ error: { code: "internal", message: err instanceof Error ? err.message : String(err) } });
      }
    }
    return true;
  }
}

export type Application = MiniExpressApp;

function express(): MiniExpressApp {
  return new MiniExpressApp();
}

express.raw = function raw(opts?: { limit?: string | number; type?: unknown }): Handler {
  const fn: Handler = (_req, _res, next) => next?.();
  (fn as unknown as Record<symbol, number>)[RAW_MARKER] = parseLimit(opts?.limit);
  return fn;
};

export default express;
