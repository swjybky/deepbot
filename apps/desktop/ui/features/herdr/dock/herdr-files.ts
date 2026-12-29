import type { TreeItem } from "nsh/base";
import type { WorkspaceFileEntry } from "../../../state/herdr-dock";

export const parentDir = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const joinPath = (dir: string, name: string) => dir ? dir + "/" + name : name;

export function absolutePath(cwd: string, path: string) {
  const full = cwd.replace(/[\\/]+$/, "") + "/" + path;
  return cwd.includes("\\") ? full.replaceAll("/", "\\") : full;
}

export function dropPath(uri: string) {
  if (!/^file:\/\/(localhost)?\//i.test(uri)) throw new Error("仅支持拖入本机文件");
  return decodeURIComponent(uri.replace(/^file:\/\/(localhost)?/i, "")).replace(/^\/([A-Za-z]:\/)/, "$1");
}

export function validName(name: string) {
  return !!name.trim() && name !== "." && name !== ".." && !/[\\/\x00-\x1f]/.test(name);
}

export function ancestors(path: string) {
  const dirs: string[] = [];
  for (let dir = parentDir(path); dir; dir = parentDir(dir)) dirs.unshift(dir);
  return dirs;
}

export function remapPath(path: string | null, from: string, to: string | null) {
  if (!path || (path !== from && !path.startsWith(from + "/"))) return path;
  return to === null ? null : to + path.slice(from.length);
}

export function indexTree(entries: WorkspaceFileEntry[]) {
  const items: TreeItem[] = [];
  const byPath = new Map<string, TreeItem>();
  const dirs: string[] = [];
  for (const entry of entries) {
    const node: TreeItem = { id: entry.path, label: entry.name };
    if (entry.type === "directory") {
      node.children = [];
      dirs.push(entry.path);
    }
    byPath.set(entry.path, node);
  }
  for (const node of byPath.values()) {
    (byPath.get(parentDir(node.id))?.children ?? items).push(node);
  }
  // Breadth first order gives Return the shallowest match without sorting on every keystroke.
  const searchOrder = [...items];
  for (const item of searchOrder) {
    if (item.children) for (const child of item.children) searchOrder.push(child);
  }
  return { items, byPath, dirs, searchOrder };
}

// Searching flat paths includes collapsed descendants. Keep shallow files first for Return.
export function filterTree(index: ReturnType<typeof indexTree>, query: string) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return { items: index.items, terms, limited: false };
  const matches: TreeItem[] = [];
  for (const { id } of index.searchOrder) {
    const path = id.toLowerCase();
    if (!terms.every(term => path.includes(term))) continue;
    if (matches.length === 500) return { items: matches, terms, limited: true };
    matches.push({ id, label: id });
  }
  return { items: matches, terms, limited: false };
}

export function highlight(label: string, terms: string[]) {
  const lower = label.toLowerCase();
  const parts: { text: string; hit: boolean }[] = [];
  let end = 0;
  for (let i = 0; i < label.length; i++) {
    for (const term of terms) if (lower.startsWith(term, i)) end = Math.max(end, i + term.length);
    const last = parts[parts.length - 1];
    if (last && last.hit === (i < end)) last.text += label.charAt(i);
    else parts.push({ text: label.charAt(i), hit: i < end });
  }
  return parts;
}
