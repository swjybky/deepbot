import { execFileSync } from "node:child_process";
import * as http from "node:http";

export const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1"] as const;
const DEFAULT_CACHE_TTL_MS = 5_000;
const PROBE_TIMEOUT_MS = 1_500;

export type SystemProxySettings = {
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy?: string[];
};

export type SystemProxyExec = (
  file: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
) => string | undefined;

export type SystemProxyProbeOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exec?: SystemProxyExec;
  now?: number;
  ttlMs?: number;
  bypassCache?: boolean;
};

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f\s]/;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function hasExplicitProxyEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return PROXY_ENV_KEYS.some((key) => Boolean(nonEmpty(env[key])));
}

export function mergeNoProxy(
  ...sources: readonly (string | readonly string[] | undefined)[]
): string {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.toLowerCase() === "<local>") return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const source of sources) {
    if (!source) continue;
    if (typeof source === "string") {
      for (const item of source.split(/[,;\s]+/)) push(item);
    } else {
      for (const item of source) push(item);
    }
  }
  for (const loopback of LOOPBACK_NO_PROXY) push(loopback);
  return out.join(",");
}

export function formatProxyUrl(
  scheme: "http" | "https" | "socks5" | "socks5h",
  rawHost: string | undefined,
  rawPort?: number | string,
  auth?: { user?: string; password?: string },
): string | undefined {
  const host = nonEmpty(rawHost);
  if (!host || CONTROL_CHARS_RE.test(host)) return undefined;
  if (SCHEME_RE.test(host)) {
    try {
      return new URL(host).toString().replace(/\/$/, "");
    } catch {
      return undefined;
    }
  }
  let hostname = host;
  let port: number | undefined;
  if (rawPort !== undefined && rawPort !== "") {
    const parsed = typeof rawPort === "number" ? rawPort : Number.parseInt(String(rawPort).trim(), 10);
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) return undefined;
    port = parsed;
  } else {
    // Allow `host:port` or `[::1]:port` when rawPort is omitted (e.g. Windows ProxyServer).
    const ipv6Match = /^\[([^\]]+)\]:(\d+)$/.exec(host);
    if (ipv6Match) {
      hostname = ipv6Match[1]!;
      const parsed = Number.parseInt(ipv6Match[2]!, 10);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) return undefined;
      port = parsed;
    } else {
      const colonIdx = host.lastIndexOf(":");
      if (colonIdx > 0 && host.indexOf(":") === colonIdx) {
        const parsed = Number.parseInt(host.slice(colonIdx + 1), 10);
        if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) return undefined;
        hostname = host.slice(0, colonIdx);
        port = parsed;
      }
    }
  }
  if (!hostname || port === undefined) return undefined;
  const formattedHost = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  const user = nonEmpty(auth?.user);
  const password = auth?.password ?? "";
  const credentials = user
    ? `${encodeURIComponent(user)}${password ? `:${encodeURIComponent(password)}` : ""}@`
    : "";
  return `${scheme}://${credentials}${formattedHost}:${port}`;
}

function unquoteGVariantString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith("\"") && trimmed.endsWith("\"")))) {
    return trimmed.slice(1, -1).replace(/\\(['"\\])/g, "$1");
  }
  return trimmed;
}

function parseGVariantStringArray(raw: string): string[] {
  const trimmed = raw.trim().replace(/^@as\s+/, "");
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  const re = /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g;
  for (const match of inner.matchAll(re)) {
    const val = (match[1] ?? match[2] ?? "").replace(/\\(['"\\])/g, "$1").trim();
    if (val) items.push(val);
  }
  return items;
}

/** Parses `gsettings list-recursively org.gnome.system.proxy` output. */
export function parseGnomeSystemProxy(output: string): SystemProxySettings | undefined {
  const values = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) continue;
    values.set(`${match[1]} ${match[2]}`, match[3]!.trim());
  }
  const mode = unquoteGVariantString(values.get("org.gnome.system.proxy mode") ?? "");
  if (mode !== "manual") return undefined;

  const useSameProxy = values.get("org.gnome.system.proxy use-same-proxy") === "true";
  const ignoreHosts = parseGVariantStringArray(values.get("org.gnome.system.proxy ignore-hosts") ?? "");

  const httpHost = unquoteGVariantString(values.get("org.gnome.system.proxy.http host") ?? "");
  const httpPort = Number.parseInt(values.get("org.gnome.system.proxy.http port") ?? "0", 10);
  const useHttpAuth = values.get("org.gnome.system.proxy.http use-authentication") === "true";
  const httpAuth = useHttpAuth
    ? {
        user: unquoteGVariantString(values.get("org.gnome.system.proxy.http authentication-user") ?? ""),
        password: unquoteGVariantString(values.get("org.gnome.system.proxy.http authentication-password") ?? ""),
      }
    : undefined;
  const httpProxy = formatProxyUrl("http", httpHost, httpPort, httpAuth);

  const httpsHost = unquoteGVariantString(values.get("org.gnome.system.proxy.https host") ?? "");
  const httpsPort = Number.parseInt(values.get("org.gnome.system.proxy.https port") ?? "0", 10);
  const httpsProxy =
    (useSameProxy && httpProxy) ? httpProxy : formatProxyUrl("http", httpsHost, httpsPort) ?? (useSameProxy ? httpProxy : undefined);

  const socksHost = unquoteGVariantString(values.get("org.gnome.system.proxy.socks host") ?? "");
  const socksPort = Number.parseInt(values.get("org.gnome.system.proxy.socks port") ?? "0", 10);
  const sameAsHttp = Boolean(httpProxy && socksHost === httpHost && socksPort === httpPort);
  const allProxy =
    (useSameProxy && httpProxy) || sameAsHttp
      ? httpProxy
      : formatProxyUrl("socks5", socksHost, socksPort);

  if (!httpProxy && !httpsProxy && !allProxy) return undefined;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(allProxy ? { allProxy } : {}),
    ...(ignoreHosts.length ? { noProxy: ignoreHosts } : {}),
  };
}

/** Parses macOS `scutil --proxy` output. */
export function parseMacScutilProxy(output: string): SystemProxySettings | undefined {
  const map = new Map<string, string>();
  const exceptions: string[] = [];
  let inExceptions = false;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (inExceptions) {
      if (line === "}") {
        inExceptions = false;
        continue;
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line);
      if (itemMatch?.[1]?.trim()) exceptions.push(itemMatch[1].trim());
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{/.test(line) || /^ExceptionsList\s*:\s*\{/.test(line)) {
      inExceptions = true;
      continue;
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (kv) map.set(kv[1]!, kv[2]!.trim());
  }

  const httpHost = map.get("HTTPProxy");
  const httpPort = map.get("HTTPPort");
  const httpProxy = map.get("HTTPEnable") === "1" ? formatProxyUrl("http", httpHost, httpPort) : undefined;

  const httpsHost = map.get("HTTPSProxy");
  const httpsPort = map.get("HTTPSPort");
  const httpsProxy = map.get("HTTPSEnable") === "1" ? formatProxyUrl("http", httpsHost, httpsPort) : undefined;

  const socksHost = map.get("SOCKSProxy");
  const socksPort = map.get("SOCKSPort");
  const socksSameAsHttp = Boolean(httpProxy && socksHost === httpHost && socksPort === httpPort);
  const allProxy =
    map.get("SOCKSEnable") === "1"
      ? (socksSameAsHttp ? httpProxy : formatProxyUrl("socks5", socksHost, socksPort))
      : undefined;

  if (!httpProxy && !httpsProxy && !allProxy) return undefined;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(allProxy ? { allProxy } : {}),
    ...(exceptions.length ? { noProxy: exceptions } : {}),
  };
}

/** Parses Windows `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` output. */
export function parseWindowsRegProxy(output: string): SystemProxySettings | undefined {
  const values = new Map<string, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.*)$/.exec(rawLine);
    if (match) values.set(match[1]!, match[2]!.trim());
  }
  const enabledRaw = values.get("ProxyEnable")?.toLowerCase() ?? "";
  if (enabledRaw !== "0x1" && enabledRaw !== "1") return undefined;

  const serverRaw = nonEmpty(values.get("ProxyServer"));
  if (!serverRaw) return undefined;

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let allProxy: string | undefined;

  if (serverRaw.includes("=")) {
    for (const part of serverRaw.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const key = part.slice(0, idx).trim().toLowerCase();
      const target = part.slice(idx + 1).trim();
      if (key === "http") httpProxy = formatProxyUrl("http", target);
      else if (key === "https") httpsProxy = formatProxyUrl("http", target);
      else if (key === "socks" || key === "socks5") allProxy = formatProxyUrl("socks5", target);
    }
  } else {
    const formatted = formatProxyUrl("http", serverRaw);
    if (formatted) {
      httpProxy = formatted;
      httpsProxy = formatted;
      allProxy = formatted;
    }
  }

  const overrideRaw = nonEmpty(values.get("ProxyOverride"));
  const noProxy = overrideRaw
    ? overrideRaw.split(/[;,\s]+/).map((s) => s.trim()).filter((s) => s && s.toLowerCase() !== "<local>")
    : [];

  if (!httpProxy && !httpsProxy && !allProxy) return undefined;
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    ...(allProxy ? { allProxy } : {}),
    ...(noProxy.length ? { noProxy } : {}),
  };
}

function defaultExec(file: string, args: readonly string[], env?: NodeJS.ProcessEnv): string | undefined {
  try {
    return execFileSync(file, [...args], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      ...(env ? { env } : {}),
    });
  } catch {
    return undefined;
  }
}

let cachedProbe: { key: string; at: number; value: SystemProxySettings | undefined } | undefined;

export function detectSystemProxy(options: SystemProxyProbeOptions = {}): SystemProxySettings | undefined {
  const env = options.env ?? process.env;
  if (env.DEEPBOT_DISABLE_SYSTEM_PROXY === "1") return undefined;

  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const useCache = !options.bypassCache && !options.exec;
  const cacheKey = `${platform}\0${env.DBUS_SESSION_BUS_ADDRESS ?? ""}\0${env.XDG_RUNTIME_DIR ?? ""}\0${env.HOME ?? ""}`;

  if (useCache && cachedProbe && cachedProbe.key === cacheKey && now - cachedProbe.at < ttlMs) {
    return cachedProbe.value;
  }

  const exec = options.exec ?? defaultExec;
  let result: SystemProxySettings | undefined;
  if (platform === "linux") {
    const out = exec("gsettings", ["list-recursively", "org.gnome.system.proxy"], env);
    if (out) result = parseGnomeSystemProxy(out);
  } else if (platform === "darwin") {
    const out = exec("scutil", ["--proxy"], env);
    if (out) result = parseMacScutilProxy(out);
  } else if (platform === "win32") {
    const out = exec(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      env,
    );
    if (out) result = parseWindowsRegProxy(out);
  }

  if (useCache) {
    cachedProbe = { key: cacheKey, at: now, value: result };
  }
  return result;
}

/**
 * Combines explicit proxy environment variables (highest priority) with optional OS proxy fallback.
 * Whenever any proxy is active, guarantees loopback exclusions in NO_PROXY/no_proxy and defaults
 * NODE_USE_ENV_PROXY=1 so Node-based child processes honor the proxy.
 */
export function applyProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  detected?: SystemProxySettings,
): NodeJS.ProcessEnv {
  const explicit = hasExplicitProxyEnv(baseEnv);
  const out: NodeJS.ProcessEnv = { ...baseEnv };

  if (!explicit && detected) {
    if (detected.httpProxy) {
      out.HTTP_PROXY = detected.httpProxy;
      out.http_proxy = detected.httpProxy;
    }
    if (detected.httpsProxy) {
      out.HTTPS_PROXY = detected.httpsProxy;
      out.https_proxy = detected.httpsProxy;
    }
    if (detected.allProxy) {
      out.ALL_PROXY = detected.allProxy;
      out.all_proxy = detected.allProxy;
    }
  }

  if (!hasExplicitProxyEnv(out)) {
    return out;
  }

  const mergedNoProxy = mergeNoProxy(out.NO_PROXY, out.no_proxy, explicit ? undefined : detected?.noProxy);
  out.NO_PROXY = mergedNoProxy;
  out.no_proxy = mergedNoProxy;
  if (!nonEmpty(out.NODE_USE_ENV_PROXY)) {
    out.NODE_USE_ENV_PROXY = "1";
  }
  return out;
}

export function resolveEffectiveProxyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: Omit<SystemProxyProbeOptions, "env"> = {},
): NodeJS.ProcessEnv {
  if (hasExplicitProxyEnv(baseEnv)) {
    return applyProxyEnv(baseEnv);
  }
  const detected = detectSystemProxy({ ...options, env: baseEnv });
  return applyProxyEnv(baseEnv, detected);
}

let lastAppliedProxySignature: string | undefined;
let disposeAppliedProxy: (() => void) | undefined;

function proxySignature(env: NodeJS.ProcessEnv): string {
  return [
    env.HTTP_PROXY ?? "",
    env.http_proxy ?? "",
    env.HTTPS_PROXY ?? "",
    env.https_proxy ?? "",
    env.ALL_PROXY ?? "",
    env.all_proxy ?? "",
    env.NO_PROXY ?? "",
    env.no_proxy ?? "",
  ].join("\0");
}

/**
 * Synchronizes Node's global fetch/http proxy dispatcher with the current effective proxy env.
 * Safe to call repeatedly: only updates the dispatcher when the effective proxy changes.
 */
export function syncGlobalProxyFromEnv(env: NodeJS.ProcessEnv): void {
  const sig = proxySignature(env);
  if (sig === lastAppliedProxySignature) return;
  const active = hasExplicitProxyEnv(env);
  if (typeof http.setGlobalProxyFromEnv === "function") {
    if (disposeAppliedProxy) {
      try { disposeAppliedProxy(); } catch { /* ignore */ }
      disposeAppliedProxy = undefined;
    }
    if (active) {
      const maybeDispose = http.setGlobalProxyFromEnv(env);
      disposeAppliedProxy = typeof maybeDispose === "function" ? maybeDispose : undefined;
    }
    lastAppliedProxySignature = sig;
  } else if (active && !nonEmpty(env.NODE_USE_ENV_PROXY)) {
    throw new Error("代理连接需要支持 setGlobalProxyFromEnv 的 Node 版本，请升级 Node 或启用 NODE_USE_ENV_PROXY=1");
  }
}

export function resetSystemProxyCacheForTest(): void {
  cachedProbe = undefined;
  lastAppliedProxySignature = undefined;
  if (disposeAppliedProxy) {
    try { disposeAppliedProxy(); } catch { /* ignore */ }
    disposeAppliedProxy = undefined;
  }
}
