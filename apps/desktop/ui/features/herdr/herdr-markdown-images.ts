import type { ViewedFile } from "../../../../../packages/agent/src/protocol";
import type { MarkdownImageSource } from "../../components/MarkdownImage";

export interface HerdrBridgeEndpoint {
  readonly url: string;
  readonly token: string;
}

export interface HerdrMarkdownImageContext {
  bridge: HerdrBridgeEndpoint | null;
  cwd?: string | undefined;
  home?: string | undefined;
}

export type HerdrImageFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type ResolvedHerdrMarkdownImage =
  | { ok: true; fetchUrl: string; imageUrl: string; name: string }
  | { ok: false; error: string };

const IMAGE_QUERY_HASH_RE = /^(.+\.(?:png|jpe?g|gif|webp|svg|bmp|ico|heic|tiff|avif))[?#].*$/i;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      BASE64_ALPHABET[(n >>> 18) & 63]! +
      BASE64_ALPHABET[(n >>> 12) & 63]! +
      BASE64_ALPHABET[(n >>> 6) & 63]! +
      BASE64_ALPHABET[n & 63]!;
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += BASE64_ALPHABET[(n >>> 18) & 63]! + BASE64_ALPHABET[(n >>> 12) & 63]! + "==";
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out +=
      BASE64_ALPHABET[(n >>> 18) & 63]! +
      BASE64_ALPHABET[(n >>> 12) & 63]! +
      BASE64_ALPHABET[(n >>> 6) & 63]! +
      "=";
  }
  return out;
}

function isWindowsAbsolute(p: string): boolean {
  return /^[a-z]:[/\\]/i.test(p);
}

function normalizePosixPath(raw: string): string {
  const isAbs = raw.startsWith("/");
  const parts = raw.split("/");
  const stack: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
      continue;
    }
    stack.push(seg);
  }
  return `${isAbs ? "/" : ""}${stack.join("/")}` || (isAbs ? "/" : ".");
}

function normalizeWindowsPath(raw: string): string {
  const drive = raw.slice(0, 2);
  const rest = raw.slice(2).replace(/\\/g, "/");
  const normalized = normalizePosixPath(rest.startsWith("/") ? rest : `/${rest}`);
  return `${drive}${normalized.replace(/\//g, "\\")}`;
}

function resolveAgainstBase(baseDir: string, relPath: string): string {
  const cleanBase = baseDir.trim().replace(/[\\/]+$/, "");
  if (isWindowsAbsolute(cleanBase)) {
    const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    return normalizeWindowsPath(`${cleanBase}/${cleanRel}`);
  }
  return normalizePosixPath(`${cleanBase}/${relPath.replace(/\\/g, "/")}`);
}

function stripImageQueryAndHash(rawPath: string): string {
  const match = IMAGE_QUERY_HASH_RE.exec(rawPath);
  return match ? match[1]! : rawPath;
}

function baseName(p: string): string {
  const clean = p.split(/[?#]/)[0] ?? p;
  const parts = clean.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || "图片";
}

function withBridgeToken(url: string, token: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}token=${encodeURIComponent(token)}`;
}

/** Resolves a Markdown image path (bridge route, absolute, `~/`, or cwd-relative) into authenticated bridge URLs. */
export function resolveHerdrMarkdownImageRequest(
  rawPath: string,
  context: HerdrMarkdownImageContext,
): ResolvedHerdrMarkdownImage {
  const bridge = context.bridge;
  if (!bridge || !bridge.url) {
    return { ok: false, error: "Herdr 服务未连接" };
  }
  const baseUrl = bridge.url.replace(/\/+$/, "");
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, error: "图片路径无效" };
  }

  // Already a Herdr bridge endpoint (e.g. `/api/herdr/image/<name>`).
  if (trimmed.startsWith("/api/herdr/")) {
    const fetchUrl = `${baseUrl}${trimmed}`;
    return {
      ok: true,
      fetchUrl,
      imageUrl: withBridgeToken(fetchUrl, bridge.token),
      name: baseName(trimmed),
    };
  }

  let candidate = stripImageQueryAndHash(trimmed);
  const home = context.home?.trim() ?? "";
  const cwd = context.cwd?.trim() ?? "";

  if (candidate.startsWith("~/") || candidate.startsWith("~\\")) {
    if (home) {
      candidate = resolveAgainstBase(home, candidate.slice(2));
    }
  } else if (candidate.startsWith("/")) {
    candidate = normalizePosixPath(candidate);
  } else if (isWindowsAbsolute(candidate)) {
    candidate = normalizeWindowsPath(candidate);
  } else {
    if (!cwd) {
      return { ok: false, error: "缺少工作目录，无法解析相对路径图片" };
    }
    candidate = resolveAgainstBase(cwd, candidate);
  }

  const fetchUrl = `${baseUrl}/api/herdr/file?path=${encodeURIComponent(candidate)}`;
  return {
    ok: true,
    fetchUrl,
    imageUrl: withBridgeToken(fetchUrl, bridge.token),
    name: baseName(candidate),
  };
}

function httpErrorMessage(status: number): string {
  if (status === 404) return "找不到图片文件";
  if (status === 403) return "不支持此图片格式或路径受限";
  if (status === 400) return "图片路径无效";
  if (status === 401) return "Herdr 图片鉴权失败";
  return `无法加载内嵌图片 (HTTP ${status})`;
}

/** Creates a MarkdownImageSource backed by the loopback Herdr bridge for Herdr chat messages. */
export function createHerdrMarkdownImageSource(
  context: HerdrMarkdownImageContext,
  fetcher: HerdrImageFetch = (input, init) => fetch(input, init),
): MarkdownImageSource {
  const bridgeUrl = context.bridge?.url?.replace(/\/+$/, "") ?? "";
  const cwd = context.cwd?.trim() ?? "";
  const home = context.home?.trim() ?? "";

  return {
    scopeKey: `herdr:${bridgeUrl}:${cwd}:${home}`,
    persistentFileUrls: true,
    load(_imageKey, update, options) {
      const rawPath = options?.path ?? options?.src ?? "";
      const resolved = resolveHerdrMarkdownImageRequest(rawPath, context);
      if (!resolved.ok) {
        update({ status: "error", message: resolved.error });
        return () => {};
      }
      const token = context.bridge?.token ?? "";
      const headers: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
      const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
      let active = true;
      const useData = options?.delivery === "data";

      void (async () => {
        try {
          const res = await fetcher(resolved.fetchUrl, {
            method: useData ? "GET" : "HEAD",
            headers,
            ...(controller ? { signal: controller.signal } : {}),
          });
          if (!active) return;
          if (!res.ok) {
            update({ status: "error", message: httpErrorMessage(res.status) });
            return;
          }
          const rawMime = (res.headers.get("content-type") ?? "image/png").split(";")[0]!.trim().toLowerCase();
          if (rawMime && !rawMime.startsWith("image/")) {
            update({ status: "error", message: "目标不是支持的图片格式" });
            return;
          }
          const mime = rawMime || "image/png";
          let content = resolved.imageUrl;
          let bytes = Number.parseInt(res.headers.get("content-length") ?? "0", 10);
          if (!Number.isFinite(bytes) || bytes < 0) bytes = 0;

          if (useData) {
            const buf = new Uint8Array(await res.arrayBuffer());
            if (!active) return;
            bytes = buf.byteLength;
            content = `data:${mime};base64,${bytesToBase64(buf)}`;
          }

          const file: ViewedFile = {
            meta: {
              name: resolved.name,
              kind: "image",
              mime,
              bytes,
              originalBytes: bytes,
              truncated: false,
              version: resolved.imageUrl,
            },
            content,
          };
          update({ status: "ready", file });
        } catch {
          if (!active) return;
          update({ status: "error", message: "无法加载内嵌图片" });
        }
      })();

      return () => {
        active = false;
        try {
          controller?.abort();
        } catch {
          /* ignore */
        }
      };
    },
  };
}
