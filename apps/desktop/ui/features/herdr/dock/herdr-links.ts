export interface FileLink { path: string; line?: number; endLine?: number }

export function parseInlineFileLink(raw: string): FileLink | null {
  let path = raw.trim();
  if (!path || path.startsWith("#") || path.startsWith("//")) return null;
  const suffix = /(?:#L(\d+)(?:-L?(\d+))?|:(\d+)(?::\d+|-(\d+))?)$/i.exec(path);
  if (suffix) path = path.slice(0, suffix.index);
  if (/^file:\/\/(localhost)?\//i.test(path)) path = path.replace(/^file:\/\/(localhost)?/i, "");
  else if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null;
  try { path = decodeURIComponent(path); } catch { return null; }
  path = path.replaceAll("\\", "/").replace(/^\/([a-z]:\/)/i, "$1");
  if (!path || /[\x00-\x1f]/.test(path) || (!/[./]/.test(path) && !suffix)) return null;
  const line = Number(suffix?.[1] ?? suffix?.[3]);
  const endLine = Number(suffix?.[2] ?? suffix?.[4]);
  return { path, ...(Number.isSafeInteger(line) && line > 0 ? {
    line, ...(Number.isSafeInteger(endLine) && endLine >= line ? { endLine } : {}),
  } : {}) };
}

export const absoluteFile = (path: string) => /^(?:[a-z]:)?\//i.test(path);
function normalize(path: string) {
  const parts: string[] = [];
  const drive = path.match(/^[a-z]:/i)?.[0] ?? "";
  for (const part of path.slice(drive.length).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return drive + "/" + parts.join("/");
}

export function resolveFileLink(raw: string, cwd: string, home: string) {
  const link = parseInlineFileLink(raw);
  cwd = cwd.replaceAll("\\", "/");
  if (!link || !absoluteFile(cwd)) return null;
  let path = link.path;
  if (path.startsWith("~/")) {
    home = home.replaceAll("\\", "/");
    if (!absoluteFile(home)) return null;
    path = home + path.slice(1);
  }
  const base = normalize(cwd).replace(/\/$/, "") + "/";
  const full = normalize(absoluteFile(path) ? path : base + path);
  const external = !full.startsWith(base);
  return { ...link, path: external ? full : full.slice(base.length), external };
}

export const isHtml = (path: string) => /\.html?$/i.test(path);
export function fileUrl(path: string) {
  return "file://" + (path.startsWith("/") ? "" : "/") + path.split("/").map(encodeURIComponent).join("/").replace(/^([a-z])%3A/i, "$1:");
}

// Avoid rewriting fenced source, existing Markdown destinations and URLs.
export function linkFileMentions(text: string) {
  let fence = "";
  return text.split("\n").map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = "";
      return line;
    }
    if (fence || !line.includes(".")) return line;
    return line.replace(/!?\[[^\]]*\]\([^)]*\)|https?:\/\/\S+|`[^`]*`|(?:^|[\s(（“："'，])((?:file:\/\/(?:localhost)?\/|(?:~|\.{1,2})?\/)?(?:[\w\u4e00-\u9fff.@+-]+\/)*[\w\u4e00-\u9fff@+-][\w\u4e00-\u9fff.@+-]*\.[a-zA-Z][a-zA-Z0-9]{0,11}(?:#L\d+(?:-L?\d+)?|:\d+(?:(?::|-)\d+)?)?)(?=$|[\s,，。！、;；:：)）”"'!?]|\.(?:\s|$))/g,
      (token, bare?: string) => {
        const code = token.startsWith("`") ? token.slice(1, -1) : "";
        const path = bare || (/^(?:file:\/\/(?:localhost)?\/)?[\w\u4e00-\u9fff@.+~/-]+\.[a-zA-Z]\w*(?:#L\d+(?:-L?\d+)?|:\d+(?:(?::|-)\d+)?)?$/.test(code) ? code : "");
        if (!path || (!path.includes("/") && !/[#:]/.test(path) && !/\.(?:md|markdown|csv|tsv|tsx?|jsx?|mjs|html?|css|json|py|rs|go|java|sh|toml|ya?ml|txt|log|pdf|zip|png|jpe?g|gif|webp|mp[34]|wav|mov)$/i.test(path))) return token;
        // Composer references use @path#L10-L20. Keep the marker in the label only.
        const target = path.startsWith("@") && /#L\d/.test(path) ? path.slice(1) : path;
        return (bare ? token.slice(0, -path.length) : "") + "[" + path + "](" + target + ")";
      });
  }).join("\n");
}
