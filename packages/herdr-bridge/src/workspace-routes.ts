// Workspace Git (Changes) & Files routes backed by Alma's verbatim gitService.ts & pathContainment.ts.
import fs from "node:fs";
import path from "node:path";
import type { MiniExpressApp } from "./shims/express";
import * as gitService from "./alma/electron/gitService";
import { registerWorkspaceFileRoutes, type WorkspaceRoots } from "./workspace-files";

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

export function registerWorkspaceDockRoutes(app: MiniExpressApp, roots: WorkspaceRoots): void {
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

  registerWorkspaceFileRoutes(app, roots);
}
