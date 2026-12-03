import { createHash, randomUUID } from "node:crypto";
import { constants, watch as fsWatch, type FSWatcher } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse, posix, resolve } from "node:path";
import { within } from "../policy/gate.ts";
import type { SkillConflictStrategy, SkillEntry } from "../protocol.ts";

export const SKILL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

export const SKILL_MD_MAX_BYTES = 512 * 1024;
export const SKILL_MAX_DEPTH = 8;
export const SKILL_MAX_FILES = 200;
export const SKILL_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const SKILL_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const SKILL_READ_DEFAULT_LINES = 400;
export const SKILL_READ_MAX_LINES = 800;
export const SKILL_DIR_LIST_MAX = 200;

export class SkillError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "SkillError";
    this.code = code;
  }
}

export function skillsDirectory(dataDir: string): string {
  return join(resolve(dataDir), "skills");
}

export function isValidSkillId(id: string): boolean {
  if (typeof id !== "string" || !id) return false;
  if (id === "." || id === ".." || id.startsWith(".")) return false;
  if (id.includes("\0") || id.includes("/") || id.includes("\\")) return false;
  if (!SKILL_ID_RE.test(id)) return false;
  if (WINDOWS_RESERVED_RE.test(id)) return false;
  return true;
}

export function decodeStrictUtf8(buf: Buffer): string | undefined {
  if (buf.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return undefined;
  }
}

export type SkillMetaParseResult =
  | { ok: true; name: string; description: string; hasFrontmatterName: boolean }
  | { ok: false; reason: string };

export function parseSkillMetaDetailed(raw: string, fallbackName: string): SkillMetaParseResult {
  if (raw.includes("\0")) {
    return { ok: false, reason: "SKILL.md 包含空字节，不是有效文本文件" };
  }
  const text = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  let name = fallbackName;
  let hasFrontmatterName = false;
  let description = "";
  let body = text;

  if (/^---(?:\r?\n|$)/.test(text)) {
    const emptyFm = /^---\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
    const fm = emptyFm ? null : /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(text);
    if (!emptyFm && !fm) {
      return { ok: false, reason: "SKILL.md 头部 frontmatter 未闭合（缺少结束的 ---）" };
    }
    body = emptyFm ? (emptyFm[1] ?? "") : (fm?.[2] ?? "");
    const header = fm?.[1] ?? "";
    const lines = header.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]!);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let val = kv[2]!.trim();
      if (val === "|" || val === ">" || val === "|-" || val === ">-" || !val) {
        const block: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!)) {
          block.push(lines[++i]!.trim());
        }
        val = block.join(" ");
      } else {
        val = val.replace(/^(['"])(.*)\1$/, "$2").trim();
      }
      if (key === "name" && val) {
        name = val;
        hasFrontmatterName = true;
      } else if (key === "description" && val) {
        description = val;
      }
    }
  }

  if (!description) {
    let inFence = false;
    for (const line of body.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        inFence = !inFence;
        continue;
      }
      if (inFence || !trimmed || trimmed.startsWith("#")) continue;
      description = trimmed;
      break;
    }
  }

  name = name.replace(/\s+/g, " ").trim() || fallbackName;
  description = description.replace(/\s+/g, " ").trim().slice(0, 240);
  if (!description) {
    return { ok: false, reason: "SKILL.md 缺少有效的技能描述（description）" };
  }
  return { ok: true, name, description, hasFrontmatterName };
}

export function parseSkillMeta(
  raw: string,
  fallbackName: string,
): { name: string; description: string } | undefined {
  const result = parseSkillMetaDetailed(raw, fallbackName);
  return result.ok ? { name: result.name, description: result.description } : undefined;
}

function slugifyCandidate(input: string): string {
  const normalized = input
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[._-]+/, "")
    .replace(/[-.]+$/, "")
    .slice(0, 64);
  return isValidSkillId(normalized) ? normalized : "";
}

function deriveSkillId(metaName: string, sourceBasename: string): string {
  const fromMeta = slugifyCandidate(metaName);
  if (fromMeta) return fromMeta;
  const fromDir = slugifyCandidate(sourceBasename);
  if (fromDir) return fromDir;
  const hash = createHash("sha256")
    .update(metaName || sourceBasename || randomUUID())
    .digest("hex")
    .slice(0, 10);
  return `skill-${hash}`;
}

function suffixSkillId(baseId: string, index: number): string {
  const suffix = `-${index}`;
  const prefix = baseId.slice(0, Math.max(1, 64 - suffix.length)).replace(/[-.]+$/, "") || "skill";
  const candidate = `${prefix}${suffix}`;
  return isValidSkillId(candidate) ? candidate : `skill-${index}`;
}

function rewriteFrontmatterName(raw: string, newName: string): string {
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = bom ? raw.slice(1) : raw;
  const fm = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$)[\s\S]*)$/.exec(text);
  if (!fm) return raw;
  const lines = fm[2]!.split(/\r?\n/);
  const escaped = JSON.stringify(newName);
  let replaced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^name\s*:/i.test(lines[i]!)) {
      lines[i] = `name: ${escaped}`;
      // Drop any continuation lines if the original name used a YAML block scalar.
      while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1]!)) {
        lines.splice(i + 1, 1);
      }
      replaced = true;
      break;
    }
  }
  if (!replaced) return raw;
  return `${bom}${fm[1]}${lines.join("\n")}${fm[3]}`;
}

async function readRegularFileLimited(
  filePath: string,
  maxBytes: number,
  tooLargeMessage: string,
  label = "SKILL.md",
): Promise<{ ok: true; buffer: Buffer } | { ok: false; kind: "unreadable" | "invalid"; reason: string }> {
  let fh;
  try {
    fh = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await fh.stat();
    if (!info.isFile()) {
      return { ok: false, kind: "unreadable", reason: `${label} 不是普通文件` };
    }
    if (info.size > maxBytes) {
      return { ok: false, kind: "invalid", reason: tooLargeMessage };
    }
    const buffer = await fh.readFile();
    if (buffer.byteLength > maxBytes) {
      return { ok: false, kind: "invalid", reason: tooLargeMessage };
    }
    return { ok: true, buffer };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return { ok: false, kind: "unreadable", reason: `${label} 不能是符号链接` };
    }
    return { ok: false, kind: "unreadable", reason: `无法读取 ${label} 文件` };
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function collectDirStats(
  dirPath: string,
  baseUpdatedAt: number,
): Promise<{ fileCount: number; totalBytes: number; updatedAt: number }> {
  let fileCount = 0;
  let totalBytes = 0;
  let updatedAt = baseUpdatedAt;

  const walk = async (current: string, depth: number) => {
    if (depth > SKILL_MAX_DEPTH || fileCount >= SKILL_MAX_FILES) return;
    const items = await readdir(current, { withFileTypes: true }).catch(() => undefined);
    if (!items) return;
    for (const item of items) {
      if (fileCount >= SKILL_MAX_FILES) break;
      const child = join(current, item.name);
      const st = await lstat(child).catch(() => undefined);
      if (!st || st.isSymbolicLink()) continue;
      if (st.mtimeMs > updatedAt) updatedAt = st.mtimeMs;
      if (st.isDirectory()) {
        await walk(child, depth + 1);
      } else if (st.isFile()) {
        fileCount += 1;
        totalBytes += st.size;
      }
    }
  };

  await walk(dirPath, 0);
  return { fileCount, totalBytes, updatedAt: Math.trunc(updatedAt) };
}

async function listRelativeFiles(
  rootDir: string,
  prefix = "",
  excludeRel?: string,
): Promise<string[]> {
  const files: string[] = [];

  const walk = async (current: string, relBase: string, depth: number) => {
    if (depth > SKILL_MAX_DEPTH || files.length >= SKILL_DIR_LIST_MAX) return;
    const entries = await readdir(current, { withFileTypes: true }).catch(() => undefined);
    if (!entries) return;
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= SKILL_DIR_LIST_MAX) break;
      const child = join(current, entry.name);
      const st = await lstat(child).catch(() => undefined);
      if (!st || st.isSymbolicLink()) continue;
      const rel = relBase ? posix.join(relBase, entry.name) : entry.name;
      if (st.isDirectory()) {
        await walk(child, rel, depth + 1);
      } else if (st.isFile()) {
        if (excludeRel && rel === excludeRel) continue;
        files.push(rel);
      }
    }
  };

  await walk(rootDir, prefix, 0);
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

async function inspectSkillDirectory(
  skillDir: string,
  id: string,
  dirMtimeMs: number,
): Promise<{ entry: SkillEntry; hasFrontmatterName: boolean }> {
  const stats = await collectDirStats(skillDir, dirMtimeMs);
  const skillMdPath = join(skillDir, "SKILL.md");
  const mdStat = await lstat(skillMdPath).catch((err: NodeJS.ErrnoException) =>
    err.code === "ENOENT" ? null : err,
  );
  if (mdStat === null) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: "missing_skill_md",
        reason: "缺少 SKILL.md 文件",
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  if (mdStat instanceof Error) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: "unreadable",
        reason: "无法访问 SKILL.md 文件",
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  if (mdStat.isSymbolicLink()) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: "unreadable",
        reason: "SKILL.md 不能是符号链接",
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  if (!mdStat.isFile()) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: "unreadable",
        reason: "SKILL.md 不是普通文件",
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  if (mdStat.size > SKILL_MD_MAX_BYTES) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: "invalid",
        reason: "SKILL.md 超过 512 KiB 大小限制",
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  const read = await readRegularFileLimited(
    skillMdPath,
    SKILL_MD_MAX_BYTES,
    "SKILL.md 超过 512 KiB 大小限制",
  );
  if (!read.ok) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: read.kind,
        reason: read.reason,
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  const decoded = decodeStrictUtf8(read.buffer);
  if (decoded === undefined) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: "unreadable",
        reason: "SKILL.md 不是有效的 UTF-8 文本文件",
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  const meta = parseSkillMetaDetailed(decoded, id);
  if (!meta.ok) {
    return {
      entry: {
        id,
        name: id,
        description: "",
        health: "invalid",
        reason: meta.reason,
        ...stats,
      },
      hasFrontmatterName: false,
    };
  }
  return {
    entry: {
      id,
      name: meta.name,
      description: meta.description,
      health: "ready",
      ...stats,
    },
    hasFrontmatterName: meta.hasFrontmatterName,
  };
}

function isValidChildName(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (name.includes("\0") || name.includes("/") || name.includes("\\")) return false;
  if (basename(name) !== name) return false;
  if (WINDOWS_RESERVED_RE.test(name)) return false;
  return true;
}

export type SkillResourceResult =
  | {
      kind: "directory";
      skillId: string;
      path: string;
      files: string[];
    }
  | {
      kind: "file";
      skillId: string;
      name: string;
      path: string;
      startLine: number;
      endLine: number;
      totalLines: number;
      truncated: boolean;
      content: string;
      companionFiles?: string[];
    };

export class SkillRegistry {
  readonly root: string;
  private cache: SkillEntry[] = [];
  private snapshotDigest = "";
  private lastScannedAt = 0;
  private lastRootMtimeMs = -1;
  private dirty = true;
  private watcher: FSWatcher | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private onChange: (() => void) | undefined;
  private opQueue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.root = skillsDirectory(dataDir);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opQueue.then(fn, fn);
    this.opQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  async ensureReady(): Promise<SkillEntry[]> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const items = await readdir(this.root).catch(() => []);
    await Promise.all(
      items
        .filter((name) => name.startsWith(".staging-") || name.startsWith(".trash-"))
        .map((name) => rm(join(this.root, name), { recursive: true, force: true }).catch(() => {})),
    );
    return this.scan();
  }

  entries(): SkillEntry[] {
    return this.cache.map((item) => ({ ...item }));
  }

  get(skillId: string): SkillEntry | undefined {
    const found = this.cache.find((item) => item.id === skillId);
    return found ? { ...found } : undefined;
  }

  async scan(): Promise<SkillEntry[]> {
    const rootInfo = await stat(this.root).catch(() => undefined);
    const dirents = rootInfo ? await readdir(this.root, { withFileTypes: true }).catch(() => undefined) : undefined;
    if (!dirents) {
      this.cache = [];
      this.snapshotDigest = "[]";
      this.lastScannedAt = Date.now();
      this.lastRootMtimeMs = -1;
      this.dirty = false;
      return [];
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    const entries: SkillEntry[] = [];
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".")) continue;
      if (!isValidSkillId(dirent.name)) continue;
      const entryPath = join(this.root, dirent.name);
      const info = await lstat(entryPath).catch(() => undefined);
      if (!info) continue;
      if (info.isSymbolicLink()) {
        entries.push({
          id: dirent.name,
          name: dirent.name,
          description: "",
          health: "unreadable",
          reason: "技能目录不能是符号链接",
          fileCount: 0,
          totalBytes: 0,
          updatedAt: Math.trunc(info.mtimeMs),
        });
        continue;
      }
      if (!info.isDirectory()) continue;
      const inspected = await inspectSkillDirectory(entryPath, dirent.name, info.mtimeMs);
      entries.push(inspected.entry);
    }
    this.cache = entries;
    this.snapshotDigest = JSON.stringify(entries);
    this.lastScannedAt = Date.now();
    this.lastRootMtimeMs = rootInfo!.mtimeMs;
    this.dirty = false;
    return this.entries();
  }

  async refreshIfStale(ttlMs = 30_000): Promise<SkillEntry[]> {
    if (!this.dirty && this.lastScannedAt > 0) {
      const rootInfo = await stat(this.root).catch(() => undefined);
      const currentMtime = rootInfo ? rootInfo.mtimeMs : -1;
      if (currentMtime === this.lastRootMtimeMs && (this.watcher || Date.now() - this.lastScannedAt < ttlMs)) {
        return this.entries();
      }
    }
    return this.scan();
  }

  watch(onChange: () => void): void {
    this.close();
    this.onChange = onChange;
    const schedule = () => {
      this.dirty = true;
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = undefined;
        const prev = this.snapshotDigest;
        void this.scan()
          .then(() => {
            if (this.snapshotDigest !== prev) {
              this.onChange?.();
            }
          })
          .catch(() => {});
      }, 150);
      this.debounceTimer.unref?.();
    };
    try {
      this.watcher = fsWatch(this.root, { recursive: true }, () => schedule());
      this.watcher.on("error", () => {});
    } catch {
      try {
        this.watcher = fsWatch(this.root, () => schedule());
        this.watcher.on("error", () => {});
      } catch {
        this.watcher = undefined;
      }
    }
  }

  close(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    try {
      this.watcher?.close();
    } catch {}
    this.watcher = undefined;
    this.onChange = undefined;
  }

  async importSkill(
    sourcePath: string,
    conflict: SkillConflictStrategy = "reject",
  ): Promise<SkillEntry> {
    return this.enqueue(() => this.doImportSkill(sourcePath, conflict));
  }

  private async doImportSkill(
    sourcePath: string,
    conflict: SkillConflictStrategy,
  ): Promise<SkillEntry> {
    if (typeof sourcePath !== "string" || !sourcePath.trim() || sourcePath.includes("\0")) {
      throw new Error("导入技能目录路径无效");
    }
    const resolvedSrc = resolve(sourcePath.trim());
    const srcReal = await realpath(resolvedSrc).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") throw new Error("源技能目录不存在");
      throw new Error("无法访问源技能目录");
    });
    const srcStat = await stat(srcReal).catch(() => {
      throw new Error("无法访问源技能目录");
    });
    if (!srcStat.isDirectory()) {
      throw new Error("导入路径必须是文件夹");
    }

    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const skillsRootReal = await realpath(this.root);
    const homeReal = await realpath(homedir()).catch(() => resolve(homedir()));
    const rootParsed = parse(srcReal).root;

    if (srcReal === "/" || srcReal === rootParsed) {
      throw new Error("不能导入系统根目录作为技能");
    }
    if (srcReal === homeReal) {
      throw new Error("不能导入用户主目录作为技能");
    }
    if (within(srcReal, skillsRootReal)) {
      throw new Error("不能导入包含 DeepBot 技能库的目录");
    }
    if (within(skillsRootReal, srcReal)) {
      throw new Error("不能从 DeepBot 技能库内部重复导入目录");
    }

    const stagingDir = join(this.root, `.staging-${randomUUID()}`);
    await mkdir(stagingDir, { mode: 0o700 });
    try {
      const budget = { fileCount: 0, totalBytes: 0 };
      const copyTree = async (srcDir: string, dstDir: string, depth: number) => {
        if (depth > SKILL_MAX_DEPTH) {
          throw new Error(`技能目录层级过深（最多 ${SKILL_MAX_DEPTH} 层）`);
        }
        const dirents = await readdir(srcDir, { withFileTypes: true });
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const dirent of dirents) {
          if (!isValidChildName(dirent.name)) {
            throw new Error(`技能目录包含非法文件名：${dirent.name}`);
          }
          const srcChild = join(srcDir, dirent.name);
          const dstChild = join(dstDir, dirent.name);
          const info = await lstat(srcChild);
          if (info.isSymbolicLink()) {
            throw new Error(`技能目录内不允许包含符号链接：${dirent.name}`);
          }
          if (info.isDirectory()) {
            if (depth + 1 > SKILL_MAX_DEPTH) {
              throw new Error(`技能目录层级过深（最多 ${SKILL_MAX_DEPTH} 层）`);
            }
            await mkdir(dstChild, { mode: 0o700 });
            await chmod(dstChild, 0o700).catch(() => {});
            await copyTree(srcChild, dstChild, depth + 1);
          } else if (info.isFile()) {
            budget.fileCount += 1;
            if (budget.fileCount > SKILL_MAX_FILES) {
              throw new Error(`技能目录文件数超过上限（最多 ${SKILL_MAX_FILES} 个文件）`);
            }
            if (info.size > SKILL_MAX_FILE_BYTES) {
              throw new Error(`文件超过单文件 5 MiB 限制：${dirent.name}`);
            }
            let fh;
            let data: Buffer;
            try {
              fh = await open(srcChild, constants.O_RDONLY | constants.O_NOFOLLOW);
              const fInfo = await fh.stat();
              if (!fInfo.isFile()) {
                throw new Error(`技能目录包含不支持的文件类型：${dirent.name}`);
              }
              if (fInfo.size > SKILL_MAX_FILE_BYTES) {
                throw new Error(`文件超过单文件 5 MiB 限制：${dirent.name}`);
              }
              data = await fh.readFile();
            } finally {
              await fh?.close().catch(() => {});
            }
            if (data.byteLength > SKILL_MAX_FILE_BYTES) {
              throw new Error(`文件超过单文件 5 MiB 限制：${dirent.name}`);
            }
            budget.totalBytes += data.byteLength;
            if (budget.totalBytes > SKILL_MAX_TOTAL_BYTES) {
              throw new Error("技能目录总大小超过 20 MiB 限制");
            }
            await writeFile(dstChild, data, { mode: 0o600 });
            await chmod(dstChild, 0o600).catch(() => {});
          } else {
            throw new Error(`技能目录包含不支持的特殊文件类型：${dirent.name}`);
          }
        }
      };

      await copyTree(srcReal, stagingDir, 0);

      const srcBasename = basename(srcReal);
      const inspected = await inspectSkillDirectory(stagingDir, srcBasename, Date.now());
      if (inspected.entry.health !== "ready") {
        throw new Error(inspected.entry.reason || "导入的目录不是有效的技能包");
      }

      const baseId = deriveSkillId(inspected.entry.name, srcBasename);
      const existing = await this.scan();
      const diskExists = async (id: string) =>
        (await lstat(join(this.root, id)).catch(() => undefined)) !== undefined;
      const findSameName = (name: string, excludeId?: string) =>
        existing.find(
          (item) =>
            item.health === "ready" &&
            item.id !== excludeId &&
            item.name.toLowerCase() === name.toLowerCase(),
        );

      const hasSameId = await diskExists(baseId);
      const sameNameOther = findSameName(inspected.entry.name, baseId);
      let targetId = baseId;
      let overwriteTargetId: string | undefined;

      if (hasSameId || sameNameOther) {
        if (conflict === "reject") {
          if (hasSameId) {
            const current = existing.find((item) => item.id === baseId);
            const label = current?.name && current.name !== baseId ? `${current.name}（${baseId}）` : baseId;
            throw new SkillError("SKILL_CONFLICT", `已存在同名技能「${label}」，请选择覆盖或重命名导入`);
          }
          throw new SkillError(
            "SKILL_CONFLICT",
            `已存在同名技能「${sameNameOther!.name}」（${sameNameOther!.id}），请选择覆盖或重命名导入`,
          );
        }

        if (conflict === "overwrite") {
          if (hasSameId && sameNameOther) {
            throw new Error(
              `技能库中已有另一目录「${sameNameOther.id}」使用相同名称「${sameNameOther.name}」，请先清理冲突目录`,
            );
          }
          targetId = hasSameId ? baseId : sameNameOther!.id;
          overwriteTargetId = targetId;
        } else {
          // conflict === "rename"
          let suffix = 2;
          let candidateId = suffixSkillId(baseId, suffix);
          let candidateName = `${inspected.entry.name}-${suffix}`;
          while (
            (await diskExists(candidateId)) ||
            findSameName(candidateId) !== undefined ||
            findSameName(candidateName) !== undefined
          ) {
            suffix += 1;
            candidateId = suffixSkillId(baseId, suffix);
            candidateName = `${inspected.entry.name}-${suffix}`;
          }
          targetId = candidateId;
          // Ensure frontmatter name is distinguishable when it would collide with an existing ready skill.
          if (
            inspected.hasFrontmatterName &&
            existing.some(
              (item) =>
                item.health === "ready" &&
                item.name.toLowerCase() === inspected.entry.name.toLowerCase(),
            )
          ) {
            const stagedMdPath = join(stagingDir, "SKILL.md");
            const readRes = await readRegularFileLimited(
              stagedMdPath,
              SKILL_MD_MAX_BYTES,
              "SKILL.md 超过 512 KiB 大小限制",
            );
            if (readRes.ok) {
              const decoded = decodeStrictUtf8(readRes.buffer);
              if (decoded !== undefined) {
                const updated = rewriteFrontmatterName(decoded, candidateName);
                await writeFile(stagedMdPath, updated, { encoding: "utf8", mode: 0o600 });
                await chmod(stagedMdPath, 0o600).catch(() => {});
              }
            }
          }
        }
      }

      const targetDir = join(this.root, targetId);
      if (overwriteTargetId) {
        const trashDir = join(this.root, `.trash-${randomUUID()}`);
        await rename(targetDir, trashDir);
        try {
          await rename(stagingDir, targetDir);
        } catch (err) {
          await rename(trashDir, targetDir).catch(() => {});
          throw err;
        }
        await rm(trashDir, { recursive: true, force: true }).catch(() => {});
      } else {
        await rename(stagingDir, targetDir);
      }

      const refreshed = await this.scan();
      const imported = refreshed.find((item) => item.id === targetId);
      if (!imported) {
        throw new Error("技能导入后扫描失败");
      }
      return imported;
    } catch (error) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async deleteSkill(skillId: string): Promise<{ deleted: boolean }> {
    return this.enqueue(async () => {
      if (!isValidSkillId(skillId)) {
        throw new Error("技能 ID 无效");
      }
      const target = join(this.root, skillId);
      const info = await lstat(target).catch((err: NodeJS.ErrnoException) =>
        err.code === "ENOENT" ? undefined : Promise.reject(err),
      );
      if (!info) {
        await this.scan();
        return { deleted: false };
      }
      if (info.isSymbolicLink()) {
        await unlink(target);
      } else {
        const trash = join(this.root, `.trash-${randomUUID()}`);
        await rename(target, trash);
        await rm(trash, { recursive: true, force: true }).catch(() => {});
      }
      await this.scan();
      return { deleted: true };
    });
  }

  async readSkillResource(
    skillId: string,
    relPath = "SKILL.md",
    startLine?: number,
    maxLines?: number,
  ): Promise<SkillResourceResult> {
    if (!isValidSkillId(skillId)) {
      throw new Error("技能 ID 无效");
    }
    const skillDir = join(this.root, skillId);
    const dirInfo = await lstat(skillDir).catch((err: NodeJS.ErrnoException) =>
      err.code === "ENOENT" ? undefined : Promise.reject(err),
    );
    if (!dirInfo) {
      throw new Error(`技能不存在或已被移除：${skillId}`);
    }
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error(`技能目录不可读：${skillId}`);
    }

    const skillsRootReal = await realpath(this.root);
    const skillDirReal = await realpath(skillDir);
    if (!within(skillsRootReal, skillDirReal) || skillDirReal === skillsRootReal) {
      throw new Error("技能目录路径越界");
    }

    const inspected = await inspectSkillDirectory(skillDirReal, skillId, dirInfo.mtimeMs);
    if (inspected.entry.health !== "ready") {
      throw new Error(`技能不可用：${inspected.entry.reason ?? inspected.entry.health}`);
    }

    if (typeof relPath !== "string") {
      throw new Error("技能资源路径无效");
    }
    const rawRel = relPath.trim();
    if (
      !rawRel ||
      rawRel.includes("\0") ||
      rawRel.includes("\\") ||
      rawRel.startsWith("/") ||
      /^[a-zA-Z]:/.test(rawRel) ||
      isAbsolute(rawRel)
    ) {
      throw new Error("技能资源路径必须为技能目录内的相对路径");
    }

    const trimmedRel = rawRel.replace(/\/+$/, "");
    let segments: string[];
    if (trimmedRel === "." || trimmedRel === "") {
      segments = [];
    } else {
      segments = trimmedRel.split("/");
      for (const seg of segments) {
        if (!seg || seg === "." || seg === "..") {
          throw new Error("技能资源路径不允许包含非法路径段");
        }
      }
    }

    let cursor = skillDirReal;
    for (const seg of segments) {
      cursor = join(cursor, seg);
      const st = await lstat(cursor).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "ENOENT") throw new Error(`技能资源不存在：${rawRel}`);
        throw new Error(`无法访问技能资源：${rawRel}`);
      });
      if (st.isSymbolicLink()) {
        throw new Error("安全策略禁止通过符号链接读取技能资源");
      }
    }

    const targetReal = await realpath(cursor);
    if (!within(skillDirReal, targetReal)) {
      throw new Error("技能资源路径越界");
    }
    const targetStat = await lstat(targetReal);
    if (targetStat.isSymbolicLink()) {
      throw new Error("安全策略禁止通过符号链接读取技能资源");
    }

    if (targetStat.isDirectory()) {
      const normalizedDir = segments.length ? segments.join("/") : ".";
      const files = await listRelativeFiles(targetReal, segments.length ? normalizedDir : "");
      return {
        kind: "directory",
        skillId,
        path: normalizedDir,
        files,
      };
    }

    if (!targetStat.isFile()) {
      throw new Error("技能资源不是普通文件");
    }

    const readRes = await readRegularFileLimited(
      targetReal,
      SKILL_MD_MAX_BYTES,
      "技能文件超过 512 KiB 读取上限",
      "技能文件",
    );
    if (!readRes.ok) {
      throw new Error(readRes.reason);
    }
    const text = decodeStrictUtf8(readRes.buffer);
    if (text === undefined) {
      throw new Error("技能文件不是有效的 UTF-8 文本");
    }

    const allLines = text.split("\n");
    const totalLines = allLines.length;
    const start = Math.max(1, Math.trunc(startLine ?? 1));
    const limit = Math.min(
      SKILL_READ_MAX_LINES,
      Math.max(1, Math.trunc(maxLines ?? SKILL_READ_DEFAULT_LINES)),
    );
    const slice = allLines.slice(start - 1, start - 1 + limit);
    const endLine = slice.length > 0 ? start + slice.length - 1 : start - 1;
    const truncated = start - 1 + slice.length < totalLines;
    const normalizedPath = segments.join("/");

    let companionFiles: string[] | undefined;
    if (normalizedPath === "SKILL.md") {
      const companions = await listRelativeFiles(skillDirReal, "", "SKILL.md");
      if (companions.length) companionFiles = companions;
    }

    return {
      kind: "file",
      skillId,
      name: inspected.entry.name,
      path: normalizedPath,
      startLine: start,
      endLine,
      totalLines,
      truncated,
      content: slice.join("\n"),
      ...(companionFiles ? { companionFiles } : {}),
    };
  }
}
