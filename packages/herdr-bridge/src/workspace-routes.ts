// Workspace Git (Changes) & Files routes backed by Alma's verbatim gitService.ts & pathContainment.ts.
import fs from "node:fs";
import path from "node:path";
import type { MiniExpressApp } from "./shims/express";
import * as gitService from "./alma/electron/gitService";
import { realPathWithin } from "./alma/electron/pathContainment";

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".next",
  ".nuxt",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  ".cache",
  "dist",
  ".nsh",
]);

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
}

function resolveExistingDir(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const abs = path.resolve(trimmed);
  try {
    if (!fs.statSync(abs).isDirectory()) return null;
    return abs;
  } catch {
    return null;
  }
}

function listWorkspaceDir(workspacePath: string, subRel: string, showHidden: boolean): WorkspaceFileEntry[] {
  const targetDir = subRel ? realPathWithin(workspacePath, subRel) : workspacePath;
  if (!targetDir) throw new Error("Path traversal detected");
  const dirents = fs.readdirSync(targetDir, { withFileTypes: true });
  const entries: WorkspaceFileEntry[] = [];
  for (const d of dirents) {
    if (!showHidden && d.name.startsWith(".")) continue;
    if (d.isDirectory() && !showHidden && DEFAULT_IGNORED_DIRS.has(d.name)) continue;
    const full = path.join(targetDir, d.name);
    const rel = path.relative(workspacePath, full).split(path.sep).join("/");
    if (d.isDirectory()) {
      entries.push({ name: d.name, path: rel, type: "directory" });
    } else if (d.isFile() || d.isSymbolicLink()) {
      let size: number | undefined;
      try {
        const st = fs.statSync(full);
        if (st.isDirectory()) {
          entries.push({ name: d.name, path: rel, type: "directory" });
          continue;
        }
        size = st.size;
      } catch {}
      entries.push({ name: d.name, path: rel, type: "file", ...(size !== undefined ? { size } : {}) });
    }
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
  return entries;
}

function readWorkspaceFile(
  workspacePath: string,
  relPath: string,
  maxBytes = 256 * 1024
): { content: string; path: string; size: number; truncated: boolean; binary: boolean } {
  const full = realPathWithin(workspacePath, relPath);
  if (!full) throw new Error("Path traversal detected");
  const st = fs.statSync(full);
  if (st.isDirectory()) throw new Error("Path is a directory");
  const fd = fs.openSync(full, "r");
  try {
    const readLen = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(readLen);
    if (readLen > 0) fs.readSync(fd, buf, 0, readLen, 0);
    // Check first 8KB for NUL bytes to identify binary files
    const probeLen = Math.min(buf.length, 8192);
    let binary = false;
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        binary = true;
        break;
      }
    }
    return {
      content: binary ? "" : buf.toString("utf8"),
      path: relPath,
      size: st.size,
      truncated: st.size > maxBytes,
      binary,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function registerWorkspaceDockRoutes(app: MiniExpressApp): void {
  // --- Git (Changes) routes backed by Alma's electron/gitService.ts ---
  app.get("/api/herdr/workspace/git/status", async (req, res) => {
    const cwd = resolveExistingDir(req.query.cwd);
    if (!cwd) return res.status(400).json({ error: "valid cwd required" });
    try {
      const status = await gitService.getStatus(cwd);
      res.json(status);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/herdr/workspace/git/diff", async (req, res) => {
    const cwd = resolveExistingDir(req.query.cwd);
    if (!cwd) return res.status(400).json({ error: "valid cwd required" });
    const filePath = typeof req.query.path === "string" && req.query.path.trim() ? req.query.path.trim() : undefined;
    const staged = req.query.staged === "1" || req.query.staged === "true";
    try {
      const diff = await gitService.getDiff(cwd, filePath, staged);
      res.json({ diff, path: filePath ?? "", staged });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/herdr/workspace/git/stage", async (req, res) => {
    const body = (req.body ?? {}) as { cwd?: unknown; paths?: unknown };
    const cwd = resolveExistingDir(body.cwd);
    const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
    if (!cwd || paths.length === 0) return res.status(400).json({ error: "cwd and paths required" });
    try {
      await gitService.stageFiles(cwd, paths);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/herdr/workspace/git/unstage", async (req, res) => {
    const body = (req.body ?? {}) as { cwd?: unknown; paths?: unknown };
    const cwd = resolveExistingDir(body.cwd);
    const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
    if (!cwd || paths.length === 0) return res.status(400).json({ error: "cwd and paths required" });
    try {
      await gitService.unstageFiles(cwd, paths);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/herdr/workspace/git/stage-all", async (req, res) => {
    const body = (req.body ?? {}) as { cwd?: unknown };
    const cwd = resolveExistingDir(body.cwd);
    if (!cwd) return res.status(400).json({ error: "valid cwd required" });
    try {
      await gitService.stageAll(cwd);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/herdr/workspace/git/unstage-all", async (req, res) => {
    const body = (req.body ?? {}) as { cwd?: unknown };
    const cwd = resolveExistingDir(body.cwd);
    if (!cwd) return res.status(400).json({ error: "valid cwd required" });
    try {
      await gitService.unstageAll(cwd);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/herdr/workspace/git/discard", async (req, res) => {
    const body = (req.body ?? {}) as { cwd?: unknown; paths?: unknown };
    const cwd = resolveExistingDir(body.cwd);
    const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === "string" && p.length > 0) : [];
    if (!cwd || paths.length === 0) return res.status(400).json({ error: "cwd and paths required" });
    try {
      await gitService.discardChanges(cwd, paths);
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/herdr/workspace/git/commit", async (req, res) => {
    const body = (req.body ?? {}) as { cwd?: unknown; message?: unknown };
    const cwd = resolveExistingDir(body.cwd);
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!cwd || !message) return res.status(400).json({ error: "cwd and message required" });
    try {
      const commit = await gitService.commit(cwd, message);
      res.json({ ok: true, commit });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Files routes backed by Alma's electron/pathContainment.ts ---
  app.get("/api/herdr/workspace/files", (req, res) => {
    const cwd = resolveExistingDir(req.query.cwd);
    if (!cwd) return res.status(400).json({ error: "valid cwd required" });
    const sub = typeof req.query.sub === "string" ? req.query.sub.trim() : "";
    const showHidden = req.query.hidden === "1" || req.query.hidden === "true";
    try {
      const entries = listWorkspaceDir(cwd, sub, showHidden);
      res.json({ cwd, sub, entries });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg === "Path traversal detected" ? 403 : 500).json({ error: msg });
    }
  });

  app.get("/api/herdr/workspace/file", (req, res) => {
    const cwd = resolveExistingDir(req.query.cwd);
    const relPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
    if (!cwd || !relPath) return res.status(400).json({ error: "valid cwd and path required" });
    const rawMax = typeof req.query.maxBytes === "string" ? parseInt(req.query.maxBytes, 10) : NaN;
    const maxBytes = Number.isFinite(rawMax) && rawMax > 0 ? Math.min(rawMax, 1024 * 1024) : 256 * 1024;
    try {
      res.json(readWorkspaceFile(cwd, relPath, maxBytes));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.status(msg === "Path traversal detected" ? 403 : 404).json({ error: msg });
    }
  });
}
