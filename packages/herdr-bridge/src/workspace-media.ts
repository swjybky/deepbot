import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import { open } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { crc32, inflateRaw } from "node:zlib";
import { isSafePathSegment } from "./alma/electron/pathContainment.ts";
import type { Request, Response } from "./shims/express.ts";

const MB = 1024 * 1024;
const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".bmp": "image/bmp", ".avif": "image/avif", ".ico": "image/x-icon",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav",
  ".ogg": "audio/ogg", ".flac": "audio/flac", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
};
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0);

async function readLimited(full: string, limit: number) {
  const file = await open(full, readFlags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error(`仅支持 ${limit / MB} MB 以内的普通文件`);
    const bytes = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) throw new Error("文件读取不完整");
    return bytes;
  } finally {
    await file.close();
  }
}

function dataUrl(mime: string, bytes: Buffer) {
  return "data:" + mime + ";base64," + bytes.toString("base64");
}

export async function rawMedia(full: string, req: Request, res: Response) {
  const mime = MIME[path.extname(full).toLowerCase()];
  if (!mime) throw new Error("仅支持图片、音视频");
  if (req.query.format === "data") {
    if (!mime.startsWith("image/")) throw new Error("仅支持图片");
    return { dataUrl: dataUrl(mime, await readLimited(full, 8 * MB)) };
  }
  const file = await open(full, readFlags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) throw new Error("媒体文件无效");
    const size = stat.size;
    let start = 0;
    let end = size - 1;
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match) {
        start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
        if (match[1] && match[2]) end = Math.min(Number(match[2]), end);
      }
      if (!match || start > end) {
        res.status(416).setHeader("Content-Range", `bytes */${size}`);
        res.end();
        return;
      }
      res.status(206).setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
    }
    res.type(mime);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Content-Length", end - start + 1);
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "HEAD") return res.end();
    await pipeline(file.createReadStream({ start, end, autoClose: false }), res as unknown as ServerResponse);
  } finally {
    await file.close();
  }
}

// ZIP32 only. Read the central directory, then inflate at most one entry in memory.
// Nothing is extracted onto disk, including symbolic links or nested archives.
function zipIndex(bytes: Buffer) {
  let end = bytes.length - 22;
  const first = Math.max(0, end - 65535);
  while (end >= first && (bytes.readUInt32LE(end) !== 0x06054b50 || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length)) end--;
  if (end < first || bytes.readUInt32LE(end + 4)) throw new Error("ZIP 文件损坏或不支持分卷");
  const count = bytes.readUInt16LE(end + 10);
  let pos = bytes.readUInt32LE(end + 16);
  if (count > 2000 || pos + bytes.readUInt32LE(end + 12) !== end) throw new Error("仅支持 2000 项以内的普通 ZIP");
  const items = new Map<string, { size: number; compressed: number; offset: number; method: number; crc: number }>();
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || bytes.readUInt32LE(pos) !== 0x02014b50) throw new Error("ZIP 目录损坏");
    const len = bytes.readUInt16LE(pos + 28);
    const next = pos + 46 + len + bytes.readUInt16LE(pos + 30) + bytes.readUInt16LE(pos + 32);
    if (next > end || len > 1024) throw new Error("ZIP 文件名无效");
    const name = bytes.toString("utf8", pos + 46, pos + 46 + len);
    if (name.split("/").every(isSafePathSegment) && !path.win32.isAbsolute(name)
      && !items.has(name) && !(bytes.readUInt16LE(pos + 8) & 1) && (bytes.readUInt16LE(pos + 40) & 0xf000) !== 0xa000) {
      items.set(name, {
        method: bytes.readUInt16LE(pos + 10), crc: bytes.readUInt32LE(pos + 16),
        compressed: bytes.readUInt32LE(pos + 20), size: bytes.readUInt32LE(pos + 24),
        offset: bytes.readUInt32LE(pos + 42),
      });
    }
    pos = next;
  }
  return items;
}

export async function zipPreview(full: string, entry?: unknown) {
  if (path.extname(full).toLowerCase() !== ".zip") throw new Error("仅支持 ZIP 文件");
  const bytes = await readLimited(full, 64 * MB);
  const items = zipIndex(bytes);
  if (entry === undefined) return { entries: Array.from(items, ([path, item]) => ({ path, size: item.size })) };
  const item = typeof entry === "string" ? items.get(entry) : undefined;
  if (!item || typeof entry !== "string") throw new Error("ZIP 条目不存在");
  const { size, offset, compressed, method, crc } = item;
  if (size > 8 * MB || (method !== 8 && method !== 0)) throw new Error("只支持 8 MB 内的存储或 Deflate 条目");
  if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50) throw new Error("ZIP 条目损坏");
  const start = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
  if (start + compressed > bytes.length) throw new Error("ZIP 条目不完整");
  const raw = bytes.subarray(start, start + compressed);
  const data = method === 8 ? await promisify(inflateRaw)(raw, { maxOutputLength: size + 1 }) : raw;
  if (data.length !== size || crc32(data) !== crc) throw new Error("ZIP 条目校验失败");
  const mime = MIME[path.extname(entry).toLowerCase()];
  if (mime?.startsWith("image/")) return { path: entry, size, binary: true, content: "", dataUrl: dataUrl(mime, data) };
  const binary = data.includes(0) || !isUtf8(data);
  if (!binary && size > 2 * MB) throw new Error("仅支持预览 2 MB 以内的文本");
  return { path: entry, size, binary, content: binary ? "" : data.toString() };
}
