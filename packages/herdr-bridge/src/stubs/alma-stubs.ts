// Minimal stubs for the few non-Herdr Alma modules imported by electron/herdr/index.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SavedAttachment = { path: string; name?: string };
export function appendAttachmentPaths(text: string, attachments: SavedAttachment[]): string {
  if (!attachments.length) return text;
  const paths = attachments.map((a) => a.path).filter(Boolean);
  return paths.length ? `${text}\n\n${paths.join("\n")}` : text;
}

export function macDisplayName(): string {
  return os.hostname();
}

export const MAX_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TEXT_LENGTH = 50_000;

export const SWARM_SKILL_NAME = "alma-swarm";
export const SWARM_SKILL = "";
export const LEAD_SKILL_NAME = "alma-lead";
export const LEAD_SKILL = "";
export const LEGION_SKILL_NAME = "alma-legion";
export const LEGION_SKILL = "";

export async function sysInfo(name: string): Promise<Record<string, unknown>> {
  return { name, platform: process.platform, arch: process.arch, cpus: os.cpus().length, totalMem: os.totalmem() };
}

export interface FileTreeNode {
  name: string;
  path: string;
  type: "file" | "directory";
  children?: FileTreeNode[];
}

export async function buildFileTree(
  root: string,
  dir: string,
  opts?: { showHiddenFiles?: boolean; maxDepth?: number }
): Promise<FileTreeNode[]> {
  const showHidden = opts?.showHiddenFiles === true;
  const maxDepth = opts?.maxDepth ?? 1;
  const walk = (cur: string, depth: number): FileTreeNode[] => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: FileTreeNode[] = [];
    for (const e of entries) {
      if (!showHidden && e.name.startsWith(".")) continue;
      const full = path.join(cur, e.name);
      const rel = path.relative(root, full);
      if (e.isDirectory()) {
        out.push({ name: e.name, path: rel, type: "directory", ...(depth < maxDepth ? { children: walk(full, depth + 1) } : {}) });
      } else {
        out.push({ name: e.name, path: rel, type: "file" });
      }
    }
    return out;
  };
  return walk(dir, 1);
}

export async function buildFileTreeShared(root: string, opts?: { showHiddenFiles?: boolean }): Promise<FileTreeNode[]> {
  return buildFileTree(root, root, { showHiddenFiles: opts?.showHiddenFiles, maxDepth: 2 });
}

export async function getFileContent(
  _workspace: string,
  filePath: string,
  opts?: { maxBytes?: number }
): Promise<{ content: string; truncated: boolean }> {
  const maxBytes = opts?.maxBytes ?? 512 * 1024;
  const buf = fs.readFileSync(filePath);
  const truncated = buf.length > maxBytes;
  return { content: (truncated ? buf.subarray(0, maxBytes) : buf).toString("utf8"), truncated };
}

export type ScreenWindowRow = { id?: number; app?: string; title?: string };

export const chromeRelayManager = {
  isConnected: () => false,
};

export async function openChromeTab(_url: string): Promise<{ ok: false }> {
  return { ok: false };
}

export function resolveHostIdForPath(_cwd: string): string | null {
  return null;
}

export function buildRemoteGitArgs(_hostId: string, _cwd: string, args: string[]): { file: string; args: string[] } {
  return { file: "git", args };
}
