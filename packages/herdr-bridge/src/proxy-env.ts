export type ProxyEnvProvider = () => NodeJS.ProcessEnv;

export const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1"] as const;

export const LOCAL_PROXY_VALUE_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function mergeLoopbackNoProxy(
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

/**
 * Extracts proxy env overrides for a local herdr-core `terminal.run` call.
 *
 * - Active proxy keys are forwarded with loopback exclusions guaranteed in NO_PROXY/no_proxy
 *   and NODE_USE_ENV_PROXY defaulting to "1".
 * - Inactive or cleared proxy keys are explicitly set to "" so a terminal never inherits
 *   stale proxy variables from a long-lived herdr-core process after system proxy is disabled
 *   or switched to another protocol/port.
 */
export function buildLocalTerminalProxyEnv(resolvedEnv: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  let hasActiveProxy = false;

  for (const key of LOCAL_PROXY_VALUE_KEYS) {
    const value = nonEmpty(resolvedEnv[key]);
    if (value) {
      out[key] = value;
      hasActiveProxy = true;
    } else {
      out[key] = "";
    }
  }

  if (hasActiveProxy) {
    const mergedNoProxy = mergeLoopbackNoProxy(resolvedEnv.NO_PROXY, resolvedEnv.no_proxy);
    out.NO_PROXY = mergedNoProxy;
    out.no_proxy = mergedNoProxy;
    out.NODE_USE_ENV_PROXY = nonEmpty(resolvedEnv.NODE_USE_ENV_PROXY) ?? "1";
  } else {
    const existingNoProxy = nonEmpty(resolvedEnv.NO_PROXY) ?? nonEmpty(resolvedEnv.no_proxy) ?? "";
    out.NO_PROXY = existingNoProxy;
    out.no_proxy = existingNoProxy;
    out.NODE_USE_ENV_PROXY = nonEmpty(resolvedEnv.NODE_USE_ENV_PROXY) ?? "";
  }

  return out;
}
