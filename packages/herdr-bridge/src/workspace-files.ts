import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import fs from "node:fs";
import * as files from "node:fs/promises";
import path from "node:path";
import { isPathWithin, isSafePathSegment, realPathWithin } from "./alma/electron/pathContainment.ts";
import type { MiniExpressApp, Request, Response } from "./shims/express.ts";
import { searchWorkspace } from "./workspace-search.ts";
import { rawMedia, zipPreview } from "./workspace-media.ts";
import { renderPdfPage } from "./workspace-pdf.ts";

export type WorkspaceRoots = () => string[];

interface WorkspaceFileEntry {
  name: string;
  path: string;
  type: "file" | "directory";
}

const IGNORED = new Set([
  ".git", "node_modules", ".next", ".nuxt", "target", "__pycache__", ".venv", "venv", ".cache", "dist", ".nsh",
]);
const MAX_ENTRIES = 20_000;
const MB = 1024 * 1024;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

// All writes, full-tree scans and watchers need a live workspace in addition to bridge authentication.
export function workspaceRoot(raw: unknown, roots: WorkspaceRoots | null): string {
  if (typeof raw !== "string" || !path.isAbsolute(raw)) fail("工作区目录无效");
  const cwd = path.resolve(raw);
  if (roots && !roots().some((dir) => path.isAbsolute(dir) && path.resolve(dir) === cwd)) {
    fail("当前工作区不可用，请重新选择会话", 403);
  }
  const real = fs.realpathSync.native(cwd);
  if (!fs.statSync(real).isDirectory()) fail("工作区目录无效");
  return real;
}

function entryPath(root: string, rel: unknown): string {
  if (typeof rel !== "string" || !rel.split("/").every(isSafePathSegment) || path.win32.isAbsolute(rel)) {
    fail("文件路径无效", 403);
  }
  const full = realPathWithin(root, rel);
  // Even a symlink pointing inside the tree could alias the root or a sibling on delete/move.
  if (!full || full === root || fs.realpathSync.native(path.dirname(full)) !== path.dirname(full)
    || fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fail("不允许操作工作区之外的路径或符号链接", 403);
  }
  return full;
}

export function visibleEntry(name: string, hidden: boolean, directory = true): boolean {
  return (hidden || !name.startsWith(".")) && !(directory && IGNORED.has(name));
}

interface TreeResult {
  entries: WorkspaceFileEntry[];
  truncated: boolean;
}

async function scan(root: string, hidden: boolean, limit: number, sub?: string): Promise<TreeResult> {
  const entries: WorkspaceFileEntry[] = [];
  const queue = [sub || ""];
  const deadline = Date.now() + 15_000;
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i]!;
    const siblings: WorkspaceFileEntry[] = [];
    let truncated = false;
    try {
      const dir = parent ? entryPath(root, parent) : root;
      for await (const item of await files.opendir(dir, { bufferSize: 256 })) {
        if (Date.now() > deadline) {
          truncated = true;
          break;
        }
        if (!visibleEntry(item.name, hidden, item.isDirectory()) || (!item.isDirectory() && !item.isFile())) continue;
        if (entries.length + siblings.length === limit) {
          truncated = true;
          break;
        }
        const rel = parent ? parent + "/" + item.name : item.name;
        siblings.push({ name: item.name, path: rel, type: item.isDirectory() ? "directory" : "file" });
      }
    } catch (err) {
      if (!parent || sub !== undefined || !["EACCES", "ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) {
        throw err;
      }
      continue;
    }
    siblings.sort((a, b) => a.type === b.type ? collator.compare(a.name, b.name) : a.type === "directory" ? -1 : 1);
    entries.push(...siblings);
    if (truncated) return { entries, truncated };
    if (sub === undefined) {
      for (const item of siblings) if (item.type === "directory") queue.push(item.path);
    }
  }
  return { entries, truncated: false };
}

const cache = new Map<string, { root: string; started: number; result: Promise<TreeResult> }>();

export function invalidateTree(root: string) {
  for (const [key, item] of cache) if (item.root === root) cache.delete(key);
}

function tree(root: string, hidden: boolean, limit: number, refresh: boolean): Promise<TreeResult> {
  const key = JSON.stringify([root, hidden, limit]);
  const prev = refresh ? undefined : cache.get(key);
  const age = Date.now() - (prev?.started ?? 0);
  if (prev && age < 1000) return prev.result;
  const result = scan(root, hidden, limit);
  cache.set(key, { root, started: Date.now(), result });
  if (cache.size > 8) cache.delete(cache.keys().next().value!);
  result.catch(() => {
    if (cache.get(key)?.result === result) cache.delete(key);
  });
  return prev && age < 3000 ? prev.result : result;
}

async function preview(root: string, rel: unknown, max: unknown) {
  const full = entryPath(root, rel);
  const requested = Number(max);
  const limit = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, 5 * MB) : 2 * MB;
  const file = await files.open(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile()) fail("只能预览普通文件");
    const size = stat.size;
    const tooLarge = size > 2 * MB && limit <= 2 * MB;
    const buf = Buffer.alloc(Math.min(size, tooLarge ? 8192 : limit));
    const { bytesRead } = await file.read(buf);
    const binary = buf.subarray(0, Math.min(bytesRead, 8192)).includes(0);
    return {
      path: rel, size, binary, tooLarge, truncated: size > bytesRead,
      content: binary || tooLarge ? "" : buf.toString("utf8", 0, bytesRead),
    };
  } finally {
    await file.close();
  }
}

function assertFree(target: string) {
  if (fs.lstatSync(target, { throwIfNoEntry: false })) fail("目标已存在，请换个名称", 409);
}

async function copyEntries(root: string, sources: unknown[], target: string, upload: boolean) {
  if (!sources.length || sources.length > 2000) fail("单次最多导入 2000 个文件");
  const destinations = new Set<string>();
  const plan: { source: string; dest: string; directory: boolean }[] = [];
  let count = 0;

  // Inspect the whole import first. A bad link or an oversized last file must not leave half a folder.
  async function collect(source: string, dest: string): Promise<void> {
    if (plan.length >= MAX_ENTRIES) fail("复制的目录过大", 413);
    const stat = await files.lstat(source);
    if (!stat.isFile() && !stat.isDirectory()) fail("仅支持复制普通文件与目录", 403);
    if (stat.isFile() && upload && (++count > 2000 || stat.size > 100 * MB)) {
      fail("单次最多导入 2000 个文件，每个文件不超过 100 MB", 413);
    }
    plan.push({ source, dest, directory: stat.isDirectory() });
    if (stat.isDirectory()) {
      for await (const item of await files.opendir(source)) {
        await collect(path.join(source, item.name), path.join(dest, item.name));
      }
    }
  }

  for (const src of sources) {
    if (typeof src !== "string" || !path.isAbsolute(src) || !isSafePathSegment(path.basename(src))) fail("导入路径无效");
    const dest = upload ? path.join(target, path.basename(src)) : target;
    if (destinations.has(dest)) fail("存在同名文件", 409);
    destinations.add(dest);
    assertFree(dest);
    if (isPathWithin(await files.realpath(src), dest)) fail("不能复制到自身目录中");
    await collect(src, dest);
  }
  for (const { source, dest, directory } of plan) {
    if (!realPathWithin(root, dest)) fail("目标超出工作区", 403);
    if (directory) await files.mkdir(dest);
    else await files.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
  }
}

export function revealCommand(full: string, directory: boolean, platform = process.platform): [string, string[]] {
  if (platform === "darwin") return ["open", directory ? [full] : ["-R", full]];
  if (platform === "win32") return ["explorer.exe", directory ? [full] : ["/select,", full]];
  if (platform === "linux" && !directory) {
    return ["gdbus", ["call", "--session", "--dest", "org.freedesktop.FileManager1",
      "--object-path", "/org/freedesktop/FileManager1", "--method", "org.freedesktop.FileManager1.ShowItems",
      JSON.stringify([pathToFileURL(full).href]), ""]];
  }
  return ["gio", ["open", directory ? full : path.dirname(full)]];
}

// Compare and replace without yielding to other bridge saves. Invalid UTF-8,
// truncated previews and stale editor buffers must never overwrite the file.
function save(full: string, { original, content }: Record<string, unknown>) {
  if (!/\.(?:md|markdown|csv|tsv)$/i.test(full) || typeof original !== "string" || typeof content !== "string"
    || original.includes("\0") || content.includes("\0")) fail("仅支持编辑 Markdown、CSV 和 TSV 文本");
  const stat = fs.lstatSync(full);
  if (!stat.isFile() || !(stat.mode & 0o222)) fail("文件只读", 403);
  if (stat.size > 2 * MB || Buffer.byteLength(content) > 2 * MB) fail("仅支持编辑不超过 2 MB 的文件", 413);
  fs.accessSync(full, fs.constants.W_OK);
  const temporary = path.join(path.dirname(full), ".herdr-" + randomUUID());
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode: stat.mode & 0o777, flush: true });
    const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const current = fs.fstatSync(fd);
      if (!current.isFile() || current.size !== Buffer.byteLength(original) || !fs.readFileSync(fd).equals(Buffer.from(original))) {
        fail("文件已被修改，请保留草稿并重新打开文件", 409);
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, full);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

async function mutate(root: string, action: string, body: Record<string, unknown>) {
  const source = (action === "upload" || action === "reveal") && body.path === "" ? root : entryPath(root, body.path);
  switch (action) {
    case "save":
      return save(source, body);
    case "reveal": {
      const [command, args] = revealCommand(source, (await files.stat(source)).isDirectory());
      try {
        await promisify(execFile)(command, args, { timeout: 10_000 });
      } catch (err) {
        if (command !== "gdbus") throw err;
        await promisify(execFile)("gio", ["open", path.dirname(source)], { timeout: 10_000 });
      }
      return;
    }
    case "create":
      return files.writeFile(source, "", { flag: "wx" });
    case "mkdir":
      return files.mkdir(source);
    case "delete":
      return files.rm(source, { recursive: true });
    case "rename":
    case "move": {
      const target = entryPath(root, body.target);
      if (isPathWithin(source, target)) fail("不能移动到自身目录中");
      // Keep the no-overwrite check and rename together across concurrent bridge calls.
      assertFree(target);
      return fs.renameSync(source, target);
    }
    case "copy":
      return copyEntries(root, [source], entryPath(root, body.target), false);
    case "upload":
      if (!Array.isArray(body.sources)) fail("请提供拖入的文件");
      return copyEntries(root, body.sources, source, true);
    default:
      fail("未知文件操作", 404);
  }
}

const enabled = (value: unknown) => value === "1" || value === "true";

export function registerWorkspaceFileRoutes(app: MiniExpressApp, roots: WorkspaceRoots) {
  // The two legacy read-only endpoints also serve authenticated clients without a live pane.
  function route(allowed: WorkspaceRoots | null, handler: (root: string, req: Request, res: Response) => Promise<unknown>) {
    return async (req: Request, res: Response) => {
      try {
        const cwd = req.method === "POST" ? (req.body as { cwd?: unknown })?.cwd : req.query.cwd;
        const result = await handler(workspaceRoot(cwd, allowed), req, res);
        if (!res.headersSent) res.json(result);
      } catch (err) {
        if (res.headersSent) return;
        const error = err as NodeJS.ErrnoException & { status?: number };
        const status = error.status ?? (error.code === "ENOENT" ? 404 : error.code === "EEXIST" ? 409 : 400);
        res.status(status).json({ error: error.code === "EEXIST" ? "目标已存在，请换个名称" : error.message });
      }
    };
  }
  app.get("/api/herdr/workspace/tree", route(roots, async (root, { query }) => {
    const max = Number(query.maxEntries);
    const limit = Number.isSafeInteger(max) && max > 0 ? Math.min(max, MAX_ENTRIES) : MAX_ENTRIES;
    return tree(root, enabled(query.hidden), limit, enabled(query.refresh));
  }));
  app.get("/api/herdr/workspace/files", route(null, async (root, { query }) => {
    const sub = typeof query.sub === "string" ? query.sub : "";
    return { cwd: root, sub, ...await scan(root, enabled(query.hidden), MAX_ENTRIES, sub) };
  }));
  app.get("/api/herdr/workspace/file", route(null, (root, { query }) => preview(root, query.path, query.maxBytes)));
  app.get("/api/herdr/workspace/search", route(roots, (root, req) =>
    searchWorkspace(req, () => scan(root, true, MAX_ENTRIES), rel => entryPath(root, rel))));
  app.get("/api/herdr/workspace/file-raw", route(roots, (root, req, res) =>
    rawMedia(entryPath(root, req.query.path), req, res)));
  app.get("/api/herdr/workspace/zip-list", route(roots, (root, { query }) =>
    zipPreview(entryPath(root, query.path))));
  app.get("/api/herdr/workspace/zip-entry", route(roots, (root, { query }) =>
    zipPreview(entryPath(root, query.path), query.entry ?? "")));
  app.get("/api/herdr/workspace/pdf-page", route(roots, (root, { query }) =>
    renderPdfPage(entryPath(root, query.path), query.page)));
  app.post("/api/herdr/workspace/file/:action", route(roots, async (root, req) => {
    try {
      await mutate(root, req.params.action!, req.body as Record<string, unknown>);
      return { ok: true };
    } finally {
      invalidateTree(root);
    }
  }));
}
