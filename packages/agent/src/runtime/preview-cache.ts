import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdir, open, readdir, rename, statfs, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { validMeta, type PreviewMeta } from "../preview.ts";
import type { PreviewSink } from "../multihost/preview-receiver.ts";

const owned = /^[a-f0-9-]{36}\.(part|mp4|webm|img|txt)$/;
export class PreviewCache {
  private dir: string;
  private init: Promise<void>;
  private reserved = 0;
  constructor(dataDir: string) {
    this.dir = join(dataDir, "cache", "file-previews");
    this.init = this.initialize(); void this.init.catch(() => {});
  }
  private async initialize() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // Startup belongs to the sole sidecar for this data directory; no handle survives its process.
    for (const name of await readdir(this.dir)) if (owned.test(name)) await unlink(join(this.dir, name));
  }
  async beginMemory(m: PreviewMeta): Promise<PreviewSink> {
    if (!validMeta(m) || this.reserved + m.bytes > 128 * 1024 * 1024) throw new Error("预览缓存空间不足");
    const buffer = Buffer.alloc(m.bytes);
    this.reserved += m.bytes;
    let position = 0, released = false;
    const release = async () => {
      if (released) return;
      released = true;
      buffer.fill(0);
      this.reserved -= m.bytes;
    };
    return {
      append: async bytes => {
        if (released || position + bytes.length > buffer.length) throw new Error("预览缓存写入失败");
        buffer.set(bytes, position);
        position += bytes.length;
      },
      finish: async sha => {
        if (released || position !== m.bytes || createHash("sha256").update(buffer).digest("hex") !== sha) throw new Error("文件校验失败");
        try {
          return m.kind === "image" ? `data:${m.mime};base64,${buffer.toString("base64")}` : new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        } finally { await release(); }
      },
      release,
    };
  }
  async begin(m: PreviewMeta, delivery: "file" | "data" = "file"): Promise<PreviewSink> {
    await this.init;
    if (!validMeta(m)) throw new Error("文件元数据无效");
    const space = await statfs(this.dir);
    if (this.reserved + m.bytes > 128 * 1024 * 1024 || space.bavail * space.bsize < m.bytes + 4096) throw new Error("预览缓存空间不足");
    this.reserved += m.bytes;
    const extension = m.kind === "video" ? (m.mime === "video/webm" ? ".webm" : ".mp4") : { text: ".txt", image: ".img" }[m.kind];
    const stem = join(this.dir, randomUUID()), part = stem + ".part", final = stem + extension;
    const fd = await open(part, "wx+", 0o600).catch(e => { this.reserved -= m.bytes; throw e; });
    let length = 0, released = false, fileReleased = false;
    const hash = createHash("sha256");
    const releaseFile = async () => {
      if (fileReleased) return;
      fileReleased = true;
      try {
        await fd.close().catch(() => {});
        for (const path of [part, final]) await unlink(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
      } finally {
        this.reserved -= m.bytes;
      }
    };
    return {
      append: async bytes => {
        if (released || length + bytes.length > m.bytes || (await fd.write(bytes)).bytesWritten !== bytes.length) throw new Error("预览缓存写入失败");
        hash.update(bytes); length += bytes.length;
      },
      finish: async sha => {
        if (released || length !== m.bytes || hash.digest("hex") !== sha || (await fd.stat()).size !== length) throw new Error("文件校验失败");
        if (m.kind === "text") {
          const buf = Buffer.alloc(length);
          if ((await fd.read(buf, 0, length, 0)).bytesRead !== length) throw new Error("文件读取不完整");
          await releaseFile();
          return new TextDecoder("utf-8", { fatal: true }).decode(buf);
        }
        if (m.kind === "image" && delivery === "data") {
          const buf = Buffer.alloc(length);
          if ((await fd.read(buf, 0, length, 0)).bytesRead !== length) throw new Error("文件读取不完整");
          await releaseFile();
          return `data:${m.mime};base64,${buf.toString("base64")}`;
        }
        await rename(part, final);
        return pathToFileURL(final).href;
      },
      release: async () => {
        if (released) return;
        released = true;
        await releaseFile();
      },
    };
  }
}
