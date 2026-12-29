import type { HerdrChatItem } from "../../../state/herdr";

export function normalizeUrl(input: string) {
  const raw = input.trim();
  if (!raw || /[\x00-\x1f\\]/.test(raw)) return "";
  const host = raw.split(/[/?#]/)[0]!;
  const port = /:(\d+)$/.exec(host)?.[1];
  const local = /^(?:localhost|\d+\.\d+\.\d+\.\d+|\[[\da-f:]+\])(?::\d+)?$/i.test(host);
  const scheme = local || port && port !== "443" ? "http://" : "https://";
  if (!/^https?:\/\//i.test(raw) && !/^(?:\[[\da-f:]+\]|[^\s:@]+)(?::\d+)?$/i.test(host)) return "";
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : scheme + raw);
    if (!url.hostname || url.username || url.password) return "";
    return url.href;
  } catch { return ""; }
}

export function recordVisit(urls: string[], url: string) {
  if (url.length > 4096 || isPreviewUrl(url) || urls[0] === url) return urls;
  return [url, ...urls.filter(item => item !== url)].slice(0, 300);
}

export function recentUrls(urls: string[]) {
  const unique = new Set<string>();
  for (const value of urls) {
    if (value.length > 4096 || !/^https?:\/\//i.test(value) || isPreviewUrl(value)) continue;
    const url = normalizeUrl(value);
    if (url) unique.add(url);
    if (unique.size >= 300) break;
  }
  return [...unique];
}

export function isPreviewUrl(url: string) {
  return /^http:\/\/127\.0\.0\.1:\d+\/preview\/[a-f0-9]{32}\//.test(url);
}

export function detectedPorts(items: HerdrChatItem[]) {
  const ports = new Set<number>();
  for (let i = items.length - 1; i >= 0 && ports.size < 12; i--) {
    const item = items[i]!;
    const output = item.tool?.result ?? (item.command === "output" ? item.text : "");
    if (!output) continue;
    const pattern = /(?:^|[^\w.-])(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})\b/gi;
    let match;
    while (ports.size < 12 && (match = pattern.exec(output))) {
      const port = Number(match[1]);
      if (port > 0 && port <= 65535) ports.add(port);
    }
  }
  return [...ports];
}
