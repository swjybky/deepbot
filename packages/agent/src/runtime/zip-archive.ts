import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink, type FileHandle } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { crc32, createDeflateRaw } from "node:zlib";
import { canonical, PolicyError, within } from "../policy/gate.ts";
import { ARCHIVE_MAX_BYTES, ARCHIVE_MAX_DEPTH, ARCHIVE_MAX_FILES } from "../preview.ts";

export type ArchiveLimits = {
  maxFiles: number;
  maxTotalBytes: number;
  maxArchiveBytes: number;
  maxDepth: number;
};

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxFiles: ARCHIVE_MAX_FILES,
  maxTotalBytes: ARCHIVE_MAX_BYTES,
  maxArchiveBytes: ARCHIVE_MAX_BYTES,
  maxDepth: ARCHIVE_MAX_DEPTH,
};

export type ArchiveTraversalOptions = {
  limits?: Partial<ArchiveLimits>;
  roots?: readonly string[];
  active?: () => boolean;
};

export type ArchiveScanResult = {
  fileCount: number;
  totalBytes: number;
  skippedSymlinks: number;
  downloadable: boolean;
  blockedReason?: string;
};

export type BuildArchiveResult = {
  bytes: number;
  totalBytes: number;
  fileCount: number;
  skippedSymlinks: number;
};

type ZipEntryRecord = {
  nameBuf: Buffer;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  localHeaderOffset: number;
};

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const DIR_OPEN_FLAGS = constants.O_RDONLY | O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_OPEN_FLAGS = constants.O_RDONLY | O_NOFOLLOW | constants.O_NONBLOCK;
const CHUNK_SIZE = 64 * 1024;
const UTF8_FLAG = 0x0800;
const PRECOMPRESSED_EXTENSIONS = new Set([
  ".zip", ".gz", ".bz2", ".xz", ".7z", ".rar",
  ".png", ".jpg", ".jpeg", ".webp", ".mp4", ".webm",
  ".apk", ".jar",
]);

function resolveLimits(partial?: Partial<ArchiveLimits>): ArchiveLimits {
  return {
    maxFiles: partial?.maxFiles ?? DEFAULT_ARCHIVE_LIMITS.maxFiles,
    maxTotalBytes: partial?.maxTotalBytes ?? DEFAULT_ARCHIVE_LIMITS.maxTotalBytes,
    maxArchiveBytes: partial?.maxArchiveBytes ?? DEFAULT_ARCHIVE_LIMITS.maxArchiveBytes,
    maxDepth: partial?.maxDepth ?? DEFAULT_ARCHIVE_LIMITS.maxDepth,
  };
}

function filesExceededMessage(maxFiles: number): string {
  return `文件夹文件数量超过 ${maxFiles} 个上限，暂不支持打包下载`;
}

function totalBytesExceededMessage(maxTotalBytes: number): string {
  return maxTotalBytes === ARCHIVE_MAX_BYTES
    ? "文件夹总大小超过 100 MiB 上限，暂不支持打包下载"
    : "文件夹总大小超过打包上限，暂不支持打包下载";
}

function archiveBytesExceededMessage(maxArchiveBytes: number): string {
  return maxArchiveBytes === ARCHIVE_MAX_BYTES
    ? "压缩包大小超过 100 MiB 上限，暂不支持打包下载"
    : "压缩包大小超过上限，暂不支持打包下载";
}

function depthExceededMessage(): string {
  return "文件夹层级过深，暂不支持打包下载";
}

function shouldStore(relPath: string, size: number): boolean {
  return size === 0 || PRECOMPRESSED_EXTENSIONS.has(extname(relPath).toLowerCase());
}

function toDosDateTime(mtimeMs: number): { dosTime: number; dosDate: number } {
  const date = new Date(Number.isFinite(mtimeMs) ? mtimeMs : Date.now());
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

async function resolveBoundary(rootDir: string, roots?: readonly string[]) {
  const allowedRoots = roots !== undefined
    ? await Promise.all(roots.map((r) => canonical(resolve(r))))
    : undefined;
  let rootInfo;
  try {
    rootInfo = await lstat(rootDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error("找不到目录");
    if (code === "EACCES" || code === "EPERM") throw new Error("没有权限读取目录");
    throw error;
  }
  if (rootInfo.isSymbolicLink()) throw new PolicyError("不允许通过符号链接打包目录");
  if (!rootInfo.isDirectory()) throw new Error("目标不是目录");
  const rootCanonical = await realpath(rootDir);
  const checkPath = (targetPath: string) => {
    if (!within(rootCanonical, targetPath)) {
      throw new PolicyError("路径越出目录边界");
    }
    if (allowedRoots && !allowedRoots.some((root) => within(root, targetPath))) {
      throw new PolicyError("路径不在事项目录、Bot 的工作区和关联文件夹、公共文件夹或已连接的文件夹内");
    }
  };
  checkPath(rootCanonical);
  return { rootCanonical, rootInfo, checkPath };
}

async function readDirectoryChecked(
  dirPath: string,
  expected: { dev: number | bigint; ino: number | bigint },
  checkPath: (targetPath: string) => void,
): Promise<string[]> {
  checkPath(dirPath);
  let handle: FileHandle;
  try {
    handle = await open(dirPath, DIR_OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error("目录不存在或已移动");
    if (code === "EACCES" || code === "EPERM") throw new Error("没有权限读取目录");
    if (code === "ELOOP") throw new PolicyError("不允许跟随符号链接");
    throw error;
  }
  try {
    const s1 = await handle.stat();
    if (!s1.isDirectory() || s1.dev !== Number(expected.dev) || s1.ino !== Number(expected.ino)) {
      throw new Error("读取过程中目录发生变化，请重试");
    }
    const entries = await readdir(dirPath);
    const s2 = await lstat(dirPath);
    if (s2.isSymbolicLink() || !s2.isDirectory() || s2.dev !== s1.dev || s2.ino !== s1.ino) {
      throw new Error("读取过程中目录发生变化，请重试");
    }
    entries.sort();
    return entries;
  } finally {
    await handle.close();
  }
}

async function writeAt(handle: FileHandle, data: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset, position + offset);
    if (bytesWritten <= 0) throw new Error("写入压缩包失败");
    offset += bytesWritten;
  }
}

function buildLocalFileHeader(entry: {
  nameBuf: Buffer;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
}): Buffer {
  const header = Buffer.allocUnsafe(30 + entry.nameBuf.length);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(UTF8_FLAG, 6);
  header.writeUInt16LE(entry.method, 8);
  header.writeUInt16LE(entry.dosTime, 10);
  header.writeUInt16LE(entry.dosDate, 12);
  header.writeUInt32LE(entry.crc >>> 0, 14);
  header.writeUInt32LE(entry.compressedSize >>> 0, 18);
  header.writeUInt32LE(entry.uncompressedSize >>> 0, 22);
  header.writeUInt16LE(entry.nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  entry.nameBuf.copy(header, 30);
  return header;
}

function buildCentralDirectoryHeader(entry: ZipEntryRecord): Buffer {
  const header = Buffer.allocUnsafe(46 + entry.nameBuf.length);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE((3 << 8) | 20, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(UTF8_FLAG, 8);
  header.writeUInt16LE(entry.method, 10);
  header.writeUInt16LE(entry.dosTime, 12);
  header.writeUInt16LE(entry.dosDate, 14);
  header.writeUInt32LE(entry.crc >>> 0, 16);
  header.writeUInt32LE(entry.compressedSize >>> 0, 20);
  header.writeUInt32LE(entry.uncompressedSize >>> 0, 24);
  header.writeUInt16LE(entry.nameBuf.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);
  header.writeUInt16LE(0, 36);
  header.writeUInt32LE(entry.externalAttr >>> 0, 38);
  header.writeUInt32LE(entry.localHeaderOffset >>> 0, 42);
  entry.nameBuf.copy(header, 46);
  return header;
}

function buildEndOfCentralDirectory(count: number, cdSize: number, cdOffset: number): Buffer {
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(cdSize >>> 0, 12);
  eocd.writeUInt32LE(cdOffset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);
  return eocd;
}

/**
 * Recursively inspect a directory without following symlinks to determine archive feasibility
 * and summary stats within configured limits.
 */
export async function scanDirectoryForArchive(
  rootDir: string,
  options?: ArchiveTraversalOptions,
): Promise<ArchiveScanResult> {
  const limits = resolveLimits(options?.limits);
  const assertActive = () => {
    if (options?.active && !options.active()) throw new Error("文件操作已取消");
  };
  assertActive();
  const { rootCanonical, rootInfo, checkPath } = await resolveBoundary(rootDir, options?.roots);

  let fileCount = 0;
  let totalBytes = 0;
  let skippedSymlinks = 0;
  let blockedReason: string | undefined;

  async function walk(dirPath: string, expected: { dev: number; ino: number }, depth: number): Promise<void> {
    assertActive();
    if (blockedReason) return;
    if (depth > limits.maxDepth) {
      blockedReason = depthExceededMessage();
      return;
    }
    const entries = await readDirectoryChecked(dirPath, expected, checkPath);
    for (const name of entries) {
      assertActive();
      if (blockedReason) return;
      const entryPath = join(dirPath, name);
      checkPath(entryPath);
      const info = await lstat(entryPath);
      if (info.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }
      if (info.isDirectory()) {
        if (depth + 1 > limits.maxDepth) {
          blockedReason = depthExceededMessage();
          return;
        }
        await walk(entryPath, { dev: info.dev, ino: info.ino }, depth + 1);
      } else if (info.isFile()) {
        if (fileCount + 1 > limits.maxFiles) {
          blockedReason = filesExceededMessage(limits.maxFiles);
          return;
        }
        if (totalBytes + info.size > limits.maxTotalBytes) {
          blockedReason = totalBytesExceededMessage(limits.maxTotalBytes);
          return;
        }
        fileCount += 1;
        totalBytes += info.size;
      }
      // Skip FIFOs, sockets, and block/character device files.
    }
  }

  await walk(rootCanonical, { dev: rootInfo.dev, ino: rootInfo.ino }, 0);
  return {
    fileCount,
    totalBytes,
    skippedSymlinks,
    downloadable: blockedReason === undefined,
    ...(blockedReason ? { blockedReason } : {}),
  };
}

/**
 * Stream a directory into a standard PKZIP archive at `zipPath` without following symlinks
 * or buffering full file payloads in memory.
 */
export async function buildDirectoryZip(
  rootDir: string,
  zipPath: string,
  options?: ArchiveTraversalOptions,
): Promise<BuildArchiveResult> {
  const limits = resolveLimits(options?.limits);
  const assertActive = () => {
    if (options?.active && !options.active()) throw new Error("文件打包已取消");
  };
  assertActive();
  const { rootCanonical, rootInfo, checkPath } = await resolveBoundary(rootDir, options?.roots);

  await mkdir(dirname(zipPath), { recursive: true, mode: 0o700 });
  let outHandle: FileHandle | undefined;
  let created = false;
  let writeOffset = 0;
  let fileCount = 0;
  let totalBytes = 0;
  let skippedSymlinks = 0;
  const records: ZipEntryRecord[] = [];

  const ensureArchiveSpace = (additionalBytes: number) => {
    if (writeOffset + additionalBytes > limits.maxArchiveBytes) {
      throw new Error(archiveBytesExceededMessage(limits.maxArchiveBytes));
    }
  };
  const ensureEntryCount = () => {
    if (records.length >= 0xffff) {
      throw new Error("压缩包内条目数量超过格式上限");
    }
  };

  try {
    outHandle = await open(zipPath, "wx+", 0o600);
    created = true;

    async function writeEmptyDirEntry(relPath: string, mtimeMs: number): Promise<void> {
      assertActive();
      ensureEntryCount();
      const nameBuf = Buffer.from(relPath, "utf8");
      const { dosTime, dosDate } = toDosDateTime(mtimeMs);
      const localHeaderOffset = writeOffset;
      const header = buildLocalFileHeader({
        nameBuf,
        method: 0,
        dosTime,
        dosDate,
        crc: 0,
        compressedSize: 0,
        uncompressedSize: 0,
      });
      ensureArchiveSpace(header.length);
      await writeAt(outHandle!, header, writeOffset);
      writeOffset += header.length;
      records.push({
        nameBuf,
        method: 0,
        dosTime,
        dosDate,
        crc: 0,
        compressedSize: 0,
        uncompressedSize: 0,
        externalAttr: ((0o040755 << 16) | 0x10) >>> 0,
        localHeaderOffset,
      });
    }

    async function writeFileEntry(
      entryPath: string,
      relPath: string,
      expected: { dev: number; ino: number },
    ): Promise<void> {
      assertActive();
      ensureEntryCount();
      if (fileCount + 1 > limits.maxFiles) {
        throw new Error(filesExceededMessage(limits.maxFiles));
      }
      fileCount += 1;

      let srcHandle: FileHandle;
      try {
        srcHandle = await open(entryPath, FILE_OPEN_FLAGS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") throw new Error("打包过程中文件被移动或删除");
        if (code === "EACCES" || code === "EPERM") throw new Error("没有权限读取目录内文件");
        if (code === "ELOOP") throw new PolicyError("不允许跟随符号链接");
        throw error;
      }

      try {
        const fdStat = await srcHandle.stat();
        if (!fdStat.isFile() || fdStat.dev !== expected.dev || fdStat.ino !== expected.ino) {
          throw new Error("打包过程中文件发生变化，请重试");
        }
        if (totalBytes + fdStat.size > limits.maxTotalBytes) {
          throw new Error(totalBytesExceededMessage(limits.maxTotalBytes));
        }

        const nameBuf = Buffer.from(relPath, "utf8");
        const store = shouldStore(relPath, fdStat.size);
        const method = store ? 0 : 8;
        const { dosTime, dosDate } = toDosDateTime(fdStat.mtimeMs);
        const localHeaderOffset = writeOffset;
        const placeholderHeader = buildLocalFileHeader({
          nameBuf,
          method,
          dosTime,
          dosDate,
          crc: 0,
          compressedSize: 0,
          uncompressedSize: 0,
        });
        ensureArchiveSpace(placeholderHeader.length);
        await writeAt(outHandle!, placeholderHeader, writeOffset);
        writeOffset += placeholderHeader.length;

        let crc = 0;
        let uncompressedSize = 0;
        let compressedSize = 0;
        const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);

        if (store) {
          let pos = 0;
          for (;;) {
            assertActive();
            const { bytesRead } = await srcHandle.read(readBuf, 0, readBuf.length, pos);
            if (bytesRead === 0) break;
            pos += bytesRead;
            totalBytes += bytesRead;
            if (totalBytes > limits.maxTotalBytes) {
              throw new Error(totalBytesExceededMessage(limits.maxTotalBytes));
            }
            const slice = readBuf.subarray(0, bytesRead);
            crc = crc32(slice, crc);
            uncompressedSize += bytesRead;
            compressedSize += bytesRead;
            ensureArchiveSpace(bytesRead);
            await writeAt(outHandle!, slice, writeOffset);
            writeOffset += bytesRead;
          }
        } else {
          async function* readChunks() {
            let pos = 0;
            for (;;) {
              assertActive();
              const { bytesRead } = await srcHandle.read(readBuf, 0, readBuf.length, pos);
              if (bytesRead === 0) break;
              pos += bytesRead;
              totalBytes += bytesRead;
              if (totalBytes > limits.maxTotalBytes) {
                throw new Error(totalBytesExceededMessage(limits.maxTotalBytes));
              }
              const slice = readBuf.subarray(0, bytesRead);
              crc = crc32(slice, crc);
              uncompressedSize += bytesRead;
              yield Buffer.from(slice);
            }
          }
          for await (const compressedChunk of Readable.from(readChunks()).compose(createDeflateRaw())) {
            assertActive();
            const buf = Buffer.isBuffer(compressedChunk) ? compressedChunk : Buffer.from(compressedChunk as Uint8Array);
            ensureArchiveSpace(buf.length);
            await writeAt(outHandle!, buf, writeOffset);
            writeOffset += buf.length;
            compressedSize += buf.length;
          }
        }

        const afterStat = await srcHandle.stat();
        if (afterStat.dev !== fdStat.dev || afterStat.ino !== fdStat.ino) {
          throw new Error("打包过程中文件发生变化，请重试");
        }

        // Patch CRC32 and sizes in the Local File Header without buffering the payload.
        const patch = Buffer.allocUnsafe(12);
        patch.writeUInt32LE(crc >>> 0, 0);
        patch.writeUInt32LE(compressedSize >>> 0, 4);
        patch.writeUInt32LE(uncompressedSize >>> 0, 8);
        await writeAt(outHandle!, patch, localHeaderOffset + 14);

        records.push({
          nameBuf,
          method,
          dosTime,
          dosDate,
          crc: crc >>> 0,
          compressedSize,
          uncompressedSize,
          externalAttr: (0o100644 << 16) >>> 0,
          localHeaderOffset,
        });
      } finally {
        await srcHandle.close();
      }
    }

    async function walk(
      dirPath: string,
      relPrefix: string,
      expected: { dev: number; ino: number; mtimeMs: number },
      depth: number,
    ): Promise<void> {
      assertActive();
      if (depth > limits.maxDepth) {
        throw new Error(depthExceededMessage());
      }
      const entries = await readDirectoryChecked(dirPath, expected, checkPath);
      let kept = 0;
      for (const name of entries) {
        assertActive();
        const entryPath = join(dirPath, name);
        checkPath(entryPath);
        const info = await lstat(entryPath);
        if (info.isSymbolicLink()) {
          skippedSymlinks += 1;
          continue;
        }
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (info.isDirectory()) {
          if (depth + 1 > limits.maxDepth) {
            throw new Error(depthExceededMessage());
          }
          await walk(entryPath, relPath, { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs }, depth + 1);
          kept += 1;
        } else if (info.isFile()) {
          await writeFileEntry(entryPath, relPath, { dev: info.dev, ino: info.ino });
          kept += 1;
        }
        // Skip FIFOs, sockets, and device files.
      }
      if (relPrefix && kept === 0) {
        await writeEmptyDirEntry(`${relPrefix}/`, expected.mtimeMs);
      }
    }

    await walk(rootCanonical, "", { dev: rootInfo.dev, ino: rootInfo.ino, mtimeMs: rootInfo.mtimeMs }, 0);

    const cdOffset = writeOffset;
    const cdChunks = records.map(buildCentralDirectoryHeader);
    const cdBuffer = Buffer.concat(cdChunks);
    const eocd = buildEndOfCentralDirectory(records.length, cdBuffer.length, cdOffset);
    ensureArchiveSpace(cdBuffer.length + eocd.length);
    if (cdBuffer.length > 0) {
      await writeAt(outHandle, cdBuffer, writeOffset);
      writeOffset += cdBuffer.length;
    }
    await writeAt(outHandle, eocd, writeOffset);
    writeOffset += eocd.length;

    await outHandle.close();
    outHandle = undefined;
    return {
      bytes: writeOffset,
      totalBytes,
      fileCount,
      skippedSymlinks,
    };
  } catch (error) {
    if (outHandle) {
      await outHandle.close().catch(() => {});
      outHandle = undefined;
    }
    if (created) {
      await unlink(zipPath).catch(() => {});
    }
    throw error;
  }
}
