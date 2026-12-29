import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { mkdir, open, stat, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { marked, type Token } from "marked";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { allowedPath, normalizeToolPathInput } from "../policy/gate.ts";
import {
  classifyTextFormat,
  DOWNLOAD_MAX_BYTES,
  linkPath,
  parseMarkdownImageTarget,
  PREVIEW_CHUNK,
  PREVIEW_LIMIT,
  sanitizeDownloadName,
  SystemPreviewRequired,
  type FileInspectResult,
  type PreviewMeta,
  type PreviewParentSource,
  type PreviewRef,
} from "../preview.ts";
import type { Artifact, Bot, HostedMessageImage, Message } from "../protocol.ts";
import type { Ledger } from "../work/ledger.ts";
import { checkLocalReadablePath, imageMime, openCheckedFile, openLocalReadableFile, readPrefix, type ArtifactFileContext } from "./artifact-files.ts";
import { chatImagePath, imageHeader, storedChatImageId } from "./chat-images.ts";
import { checkPreviewMp4 } from "./preview-mp4.ts";
import { isPreviewWebm } from "./preview-webm.ts";
import { buildDirectoryZip, scanDirectoryForArchive } from "./zip-archive.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const changed = () => new Error("文件或读取授权已变化，请重新打开");
const mismatch = () => new Error("交付后文件已变化，校验未通过");
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const MAX_VERIFIED_SNAPSHOTS = 512;
const verifiedSnapshots = new Map<string, string>();

function isVerifiedSnapshot(path: string, stamp: string): boolean {
  const hit = verifiedSnapshots.get(path);
  if (hit !== stamp) return false;
  verifiedSnapshots.delete(path);
  verifiedSnapshots.set(path, stamp);
  return true;
}

function rememberVerifiedSnapshot(path: string, stamp: string): void {
  verifiedSnapshots.delete(path);
  verifiedSnapshots.set(path, stamp);
  if (verifiedSnapshots.size > MAX_VERIFIED_SNAPSHOTS) {
    const oldest = verifiedSnapshots.keys().next().value;
    if (oldest !== undefined) verifiedSnapshots.delete(oldest);
  }
}

const EXTENSION_MIMES: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".mdx": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".jsonc": "application/json",
  ".jsonl": "application/x-ndjson",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".bz2": "application/x-bzip2",
  ".xz": "application/x-xz",
  ".apk": "application/vnd.android.package-archive",
  ".jar": "application/java-archive",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".wasm": "application/wasm",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

function inferMimeByExtension(name: string): string {
  return EXTENSION_MIMES[extname(name).toLowerCase()] ?? "application/octet-stream";
}

function decodeUtf8Text(bytes: Buffer, stream: boolean): string | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream });
  } catch {
    return undefined;
  }
  return CONTROL_CHAR_RE.test(text) ? undefined : text;
}

function checkImageDimensions(mime: string, raw: Buffer): { width: number; height: number } | undefined {
  if (mime === "image/gif") {
    if (raw.length < 10) return undefined;
    const width = raw.readUInt16LE(6), height = raw.readUInt16LE(8);
    return width > 0 && height > 0 && width * height <= 36_000_000 ? { width, height } : undefined;
  }
  if (mime === "image/webp" && raw.toString("ascii", 12, 16) === "VP8X" && ((raw[20] ?? 0) & 2)) {
    return undefined;
  }
  try {
    const dims = imageHeader(raw);
    return dims.width > 0 && dims.height > 0 && dims.width * dims.height <= 36_000_000 ? dims : undefined;
  } catch {
    return undefined;
  }
}

export function messageLinkPath(text: string, key: string) {
  let path = "";
  function links(tokens: Token[], depth: number) {
    if (depth > 48) return;
    for (const t of tokens) {
      if (t.type === "link" && (t.raw.startsWith("[") || t.raw.startsWith("<"))) {
        const candidate = linkPath(t.href); if (candidate && digest(candidate) === key) path = candidate;
      } else if (t.type === "table") {
        for (const cell of [...t.header, ...t.rows.flat()]) links(cell.tokens, depth + 1);
      } else if (t.type === "list") links(t.items, depth + 1);
      else if (["heading", "paragraph", "blockquote", "list_item", "text", "strong", "em", "del"].includes(t.type) && "tokens" in t && t.tokens) links(t.tokens, depth + 1);
      if (path) return;
    }
  }
  if (/^[0-9a-f]{64}$/.test(key) && text.length <= 1024 * 1024) links(marked.lexer(text), 0);
  if (!path) throw new Error("找不到该回复中的文件链接");
  return path;
}
export function extractMarkdownImageTargets(text: string): Array<{ key: string; path: string }> {
  const targets: Array<{ key: string; path: string }> = [];
  if (!text || text.length > 1024 * 1024 || !text.includes("![")) return targets;
  const seen = new Set<string>();
  function images(tokens: Token[], depth: number) {
    if (depth > 48) return;
    for (const t of tokens) {
      if (t.type === "image") {
        const parsed = parseMarkdownImageTarget(t.href);
        if (parsed.kind === "file") {
          const key = digest(parsed.path);
          if (!seen.has(key)) {
            seen.add(key);
            targets.push({ key, path: parsed.path });
          }
        }
      } else if (t.type === "table") {
        for (const cell of [...t.header, ...t.rows.flat()]) images(cell.tokens, depth + 1);
      } else if (t.type === "list") images(t.items, depth + 1);
      else if (["heading", "paragraph", "blockquote", "list_item", "text", "strong", "em", "del", "link"].includes(t.type) && "tokens" in t && t.tokens) images(t.tokens, depth + 1);
    }
  }
  images(marked.lexer(text), 0);
  return targets;
}
export function markdownImagePath(text: string, key: string, notFound = "找不到该文档中的图片引用") {
  const match = /^[0-9a-f]{64}$/.test(key) ? extractMarkdownImageTargets(text).find(t => t.key === key) : undefined;
  if (!match) throw new Error(notFound);
  return match.path;
}
export type PreviewReader = {
  meta: PreviewMeta;
  read(offset: number, length: number): Promise<Buffer>;
  check(): Promise<void>;
  close(): Promise<void>;
  expected?: string;
  oneShot?: boolean;
  /** Validated local static image path eligible for zero-copy local `file://` delivery. */
  directFilePath?: string;
};
type Inputs = {
  ref: PreviewRef; hostId: string; dataDir: string; images: ImageProcessor;
  local?: boolean | undefined;
  guest?: boolean | undefined;
  active(): boolean; ledger(workId?: string): Promise<Readonly<Ledger>>; message(id: string, thread: string): Promise<Message | undefined>;
  roots(bot: Bot, l: Readonly<Ledger>): string[]; assertOwner(bot: Bot): void;
};
export type InspectInputs = Omit<Inputs, "images"> & { images?: ImageProcessor };

type ResolvedSource =
  | { kind: "inlineArtifact"; artifact: Artifact; check(): Promise<void> }
  | {
      kind: "target";
      name: string;
      input: string;
      expected?: string | undefined;
      hostedImage?: HostedMessageImage | undefined;
      imageOnly: boolean;
      oneShot: boolean;
      context(): Promise<ArtifactFileContext>;
    };

const versionOf = (info: Stats) => [info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs].join("/");

function isChatPreviewSource(source: PreviewRef["source"]): boolean {
  return source.kind === "messageLink" ||
    source.kind === "messageImage" ||
    (source.kind === "markdownImage" && source.parent.kind === "messageLink");
}

async function resolveControlledSource(i: InspectInputs, mode: "preview" | "download" | "inspect"): Promise<ResolvedSource> {
  const { ref, hostId } = i, source = ref.source;
  if (ref.ownerHostId !== hostId) throw changed();
  if (mode !== "preview" && source.kind !== "messageLink" && source.kind !== "artifact") {
    throw new Error(mode === "inspect" ? "不支持识别此文件来源" : "不支持下载此文件来源");
  }
  async function owner() {
    const l = await i.ledger(), b = l.data.bots.find(b => b.id === ref.botId);
    if (!i.active() || !b || b.hidden || (b.homeHostId && b.homeHostId !== hostId) || (b.placement && b.placement !== "active") ||
      (b.ownerEpoch ?? 0) !== ref.ownerEpoch) throw changed();
    i.assertOwner(b);
    return { l, b };
  }
  async function readMarkdownParent(parent: PreviewParentSource): Promise<{ markdown: string; baseDir: string; checkParent(): Promise<void> }> {
    const start = await owner();
    if (parent.kind === "artifact") {
      const a = start.l.data.artifacts.find(x => x.id === parent.artifactId);
      const w = a && start.l.data.works.find(x => x.id === a.workId && x.ownerBotId === ref.botId);
      if (!a || !w) throw new Error("此 Bot 没有该文件产物");
      if (!a.path) {
        if (a.text === undefined) throw new Error("该产物没有可预览的正文");
        if (!/\.(md|markdown)$/i.test(a.name)) throw new Error("只有 Markdown 文档才能读取内嵌图片");
        if (Buffer.byteLength(a.text) > PREVIEW_LIMIT.text) throw new Error("Markdown 文档过大，无法解析内嵌图片");
        const snapshotText = a.text, snapshotName = a.name;
        return {
          markdown: snapshotText,
          baseDir: w.cwd,
          checkParent: async () => {
            const { l } = await owner();
            const current = l.data.artifacts.find(x => x.id === parent.artifactId);
            if (!current || current.path || current.text !== snapshotText || current.name !== snapshotName ||
              !l.data.works.some(x => x.id === current.workId && x.ownerBotId === ref.botId)) throw changed();
          },
        };
      }
      if (!/\.(md|markdown)$/i.test(basename(a.path))) throw new Error("只有 Markdown 文档才能读取内嵌图片");
      const artifactPath = a.path, artifactHash = a.hash;
      const parentCtx: ArtifactFileContext = { cwd: w.cwd, roots: i.roots(start.b, start.l), settings: start.l.data.settings };
      const opened = await openCheckedFile(parentCtx, artifactPath);
      try {
        const s = await opened.file.stat();
        if (!s.isFile()) throw new Error("只能读取普通文件");
        if (s.size > PREVIEW_LIMIT.text) throw new Error("Markdown 文档过大，无法解析内嵌图片");
        const bytes = await readPrefix(opened.file, s.size);
        if (bytes.length !== s.size) throw changed();
        if (artifactHash && digest(bytes) !== artifactHash) throw mismatch();
        let markdown: string;
        try { markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { throw new Error("不是可预览的 UTF-8 文本"); }
        const resolvedPath = opened.path, parentVersion = versionOf(s);
        return {
          markdown,
          baseDir: dirname(resolvedPath),
          checkParent: async () => {
            const { l, b } = await owner();
            const current = l.data.artifacts.find(x => x.id === parent.artifactId);
            const work = current && l.data.works.find(x => x.id === current.workId && x.ownerBotId === b.id);
            if (!work || current?.path !== artifactPath || current.hash !== artifactHash) throw changed();
            const ctx: ArtifactFileContext = { cwd: work.cwd, roots: i.roots(b, l), settings: l.data.settings };
            if (await allowedPath(ctx, artifactPath, ctx.roots) !== resolvedPath) throw changed();
            if (versionOf(await stat(resolvedPath)) !== parentVersion) throw changed();
          },
        };
      } finally {
        await opened.file.close();
      }
    }
    const m = await i.message(parent.messageId, start.b.threadId);
    if (!m || m.threadId !== start.b.threadId) throw new Error("找不到该会话中的消息");
    if (m.author.kind !== "bot" || m.author.id !== ref.botId) throw new Error("不是该 Bot 的回复");
    const parentReplyText = m.text;
    const parentInput = messageLinkPath(parentReplyText, parent.linkKey);
    if (!isAbsolute(parentInput)) throw new Error("不是归属电脑上的绝对路径");
    if (!/\.(md|markdown)$/i.test(basename(parentInput))) throw new Error("只有 Markdown 文档才能读取内嵌图片");
    const parentPath = (cwd: string) => resolve(cwd, normalizeToolPathInput(parentInput));
    const opened = await openLocalReadableFile(parentPath(start.b.workspace));
    try {
      const s = await opened.file.stat();
      if (!s.isFile()) throw new Error("只能读取普通文件");
      if (s.size > PREVIEW_LIMIT.text) throw new Error("Markdown 文档过大，无法解析内嵌图片");
      const bytes = await readPrefix(opened.file, s.size);
      if (bytes.length !== s.size) throw changed();
      let markdown: string;
      try { markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { throw new Error("不是可预览的 UTF-8 文本"); }
      const resolvedPath = opened.path, parentVersion = versionOf(s);
      return {
        markdown,
        baseDir: dirname(resolvedPath),
        checkParent: async () => {
          const { l, b } = await owner();
          if (b.threadId !== start.b.threadId) throw changed();
          const currentMsg = l.data.messages.find(x => x.id === parent.messageId && x.threadId === b.threadId) ?? await i.message(parent.messageId, b.threadId);
          if (!currentMsg || currentMsg.threadId !== b.threadId || currentMsg.author.kind !== "bot" ||
            currentMsg.author.id !== ref.botId || currentMsg.text !== parentReplyText) throw changed();
          await checkLocalReadablePath(parentPath(b.workspace), resolvedPath);
          if (versionOf(await stat(resolvedPath)) !== parentVersion) throw changed();
        },
      };
    } finally {
      await opened.file.close();
    }
  }

  const first = await owner();
  let name: string, input: string, expected: string | undefined, replyText: string | undefined;
  let hostedImage: HostedMessageImage | undefined;
  let imageOnly = false, oneShot = false;
  let parentDoc: { markdown: string; baseDir: string; checkParent(): Promise<void> } | undefined;
  if (source.kind === "artifact") {
    const a = first.l.data.artifacts.find(a => a.id === source.artifactId);
    if (!a || !first.l.data.works.some(w => w.id === a.workId && w.ownerBotId === ref.botId)) throw new Error("此 Bot 没有该文件产物");
    if (!a.path) {
      if (a.text === undefined) throw new Error(mode === "download" ? "该产物没有可下载的正文" : "该产物没有可预览的正文");
      return {
        kind: "inlineArtifact",
        artifact: a,
        check: async () => {
          const { l } = await owner();
          const current = l.data.artifacts.find(x => x.id === a.id);
          if (!current || current.path || current.text !== a.text ||
            !l.data.works.some(w => w.id === current.workId && w.ownerBotId === ref.botId)) throw changed();
        },
      };
    }
    name = basename(a.path) || a.name; input = a.path; expected = a.hash;
  } else if (source.kind === "markdownImage") {
    parentDoc = await readMarkdownParent(source.parent);
    input = markdownImagePath(parentDoc.markdown, source.imageKey);
    name = basename(input);
    imageOnly = true;
    oneShot = true;
  } else {
    const m = await i.message(source.messageId, first.b.threadId);
    if (!m || m.threadId !== first.b.threadId) throw new Error("找不到该会话中的消息");
    if (source.kind === "chatImage") {
      const img = m.images?.find(img => img.id === source.imageId);
      if (!img) throw new Error("找不到该消息的图片");
      name = img.name; input = chatImagePath(i.dataDir, img.id); expected = img.id;
    } else if (source.kind === "messageImage") {
      if (m.author.kind !== "bot" || m.author.id !== ref.botId) throw new Error("不是该 Bot 的回复");
      replyText = m.text;
      input = markdownImagePath(replyText, source.imageKey, "找不到该回复中的图片引用");
      name = basename(input);
      imageOnly = true;
      oneShot = true;
      const candidate = m.hostedImages?.[source.imageKey];
      const candidateId = candidate ? storedChatImageId(candidate.id) : undefined;
      if (candidate && candidateId) {
        hostedImage = { ...candidate, id: candidateId };
      }
    } else {
      if (m.author.kind !== "bot" || m.author.id !== ref.botId) throw new Error("不是该 Bot 的回复");
      replyText = m.text;
      input = messageLinkPath(replyText, source.linkKey);
      if (!isAbsolute(input)) throw new Error("不是归属电脑上的绝对路径");
      name = basename(input);
    }
  }

  async function context(): Promise<ArtifactFileContext> {
    if (parentDoc) await parentDoc.checkParent();
    const { l, b } = await owner();
    let cwd = b.workspace;
    if (source.kind === "artifact") {
      const a = l.data.artifacts.find(a => a.id === source.artifactId), w = l.data.works.find(w => w.id === a?.workId && w.ownerBotId === b.id);
      if (!w || a?.path !== input || a.hash !== expected) throw changed();
      cwd = w.cwd;
    } else if (source.kind === "markdownImage") {
      cwd = parentDoc!.baseDir;
    } else {
      if (b.threadId !== first.b.threadId) throw changed();
      const m = l.data.messages.find(m => m.id === source.messageId && m.threadId === b.threadId) ?? await i.message(source.messageId, b.threadId);
      if (!m || m.threadId !== b.threadId || (source.kind === "chatImage" ? !m.images?.some(img => img.id === source.imageId) :
        m.author.kind !== "bot" || m.author.id !== ref.botId || m.text !== replyText ||
        (source.kind === "messageImage" && hostedImage && m.hostedImages?.[source.imageKey]?.id !== hostedImage.id))) throw changed();
      if (source.kind === "messageImage" && m.workId) {
        const w = (await i.ledger(m.workId)).data.works.find(w => w.id === m.workId && w.ownerBotId === b.id);
        if (w) cwd = w.cwd;
      }
    }
    return { cwd, roots: i.roots(b, l), settings: l.data.settings };
  }

  return { kind: "target", name, input, expected, hostedImage, imageOnly, oneShot, context };
}

export async function inspectPreviewSource(i: InspectInputs): Promise<FileInspectResult> {
  const resolved = await resolveControlledSource(i, "inspect");
  if (resolved.kind === "inlineArtifact") {
    const bytes = Buffer.byteLength(resolved.artifact.text!, "utf8");
    const rawName = (resolved.artifact.name || "artifact.txt").slice(0, 256);
    const textFormat = classifyTextFormat(rawName);
    const downloadable = bytes <= DOWNLOAD_MAX_BYTES;
    return {
      name: rawName,
      downloadName: sanitizeDownloadName(rawName, "artifact.txt"),
      entryType: "file",
      previewKind: "text",
      textFormat,
      mime: textFormat === "markdown" ? "text/markdown" : "text/plain",
      bytes,
      downloadable,
      ...(!downloadable ? { downloadBlockedReason: "文件超过 100 MiB 上限，暂不支持下载" } : {}),
    };
  }

  const ctx = await resolved.context();
  const unrestrictedChatPath = isChatPreviewSource(i.ref.source);
  const { file, path } = unrestrictedChatPath
    ? await openLocalReadableFile(resolve(ctx.cwd, normalizeToolPathInput(resolved.input)), true)
    : await openCheckedFile(ctx, resolved.input, true);
  try {
    const s = await file.stat();
    if (s.isDirectory()) {
      const rawName = (resolved.name || basename(path) || "folder").slice(0, 256);
      const scan = await scanDirectoryForArchive(path, {
        ...(unrestrictedChatPath ? {} : { roots: ctx.roots }),
        active: i.active,
      });
      return {
        name: rawName,
        downloadName: `${sanitizeDownloadName(rawName, "folder")}.zip`,
        entryType: "directory",
        mime: "application/zip",
        bytes: scan.totalBytes,
        fileCount: scan.fileCount,
        downloadable: scan.downloadable,
        ...(scan.blockedReason ? { downloadBlockedReason: scan.blockedReason } : {}),
      };
    }
    if (!s.isFile()) throw new Error("只能读取普通文件或目录");

    const rawName = (resolved.name || basename(path) || "download").slice(0, 256);
    const downloadName = sanitizeDownloadName(rawName, "download");
    const downloadable = s.size <= DOWNLOAD_MAX_BYTES;
    const blocked = downloadable ? {} : { downloadBlockedReason: "文件超过 100 MiB 上限，暂不支持下载" };
    const head = await readPrefix(file, 16);
    const imgMime = imageMime(head);
    if (imgMime) {
      let previewKind: "image" | undefined;
      if (s.size <= PREVIEW_LIMIT.image) {
        const raw = await readPrefix(file, s.size);
        if (checkImageDimensions(imgMime, raw)) previewKind = "image";
      }
      return {
        name: rawName,
        downloadName,
        entryType: "file",
        ...(previewKind ? { previewKind } : {}),
        mime: imgMime,
        bytes: s.size,
        downloadable,
        ...blocked,
      };
    }

    const mp4 = head.toString("ascii", 4, 8) === "ftyp";
    if (mp4) {
      let previewKind: "video" | undefined;
      if (s.size <= PREVIEW_LIMIT.video) {
        try {
          await checkPreviewMp4(file, s.size, i.ref.videoProfile);
          previewKind = "video";
        } catch {
          // Unsupported MP4 profile remains downloadable as a generic video file.
        }
      }
      return {
        name: rawName,
        downloadName,
        entryType: "file",
        ...(previewKind ? { previewKind } : {}),
        mime: "video/mp4",
        bytes: s.size,
        downloadable,
        ...blocked,
      };
    }

    if (i.ref.videoProfile === "linux" && s.size <= PREVIEW_LIMIT.video && await isPreviewWebm(file, head)) {
      return {
        name: rawName,
        downloadName,
        entryType: "file",
        previewKind: "video",
        mime: "video/webm",
        bytes: s.size,
        downloadable,
        ...blocked,
      };
    }

    if (head.toString("latin1", 0, 5) !== "%PDF-") {
      const bytes = await readPrefix(file, Math.min(s.size, PREVIEW_LIMIT.text));
      if (decodeUtf8Text(bytes, bytes.length < s.size) !== undefined) {
        const textFormat = classifyTextFormat(rawName);
        return {
          name: rawName,
          downloadName,
          entryType: "file",
          previewKind: "text",
          textFormat,
          mime: textFormat === "markdown" ? "text/markdown" : "text/plain",
          bytes: s.size,
          downloadable,
          ...blocked,
        };
      }
    }

    return {
      name: rawName,
      downloadName,
      entryType: "file",
      mime: head.toString("latin1", 0, 5) === "%PDF-" ? "application/pdf" : inferMimeByExtension(rawName),
      bytes: s.size,
      downloadable,
      ...blocked,
    };
  } finally {
    await file.close();
  }
}

export async function openPreviewSource(i: Inputs): Promise<PreviewReader> {
  const { ref } = i, source = ref.source;
  const downloadMode = ref.mode === "download";
  const resolved = await resolveControlledSource(i, downloadMode ? "download" : "preview");

  if (resolved.kind === "inlineArtifact") {
    const a = resolved.artifact;
    if (downloadMode) {
      const data = Buffer.from(a.text!, "utf8");
      if (data.length > DOWNLOAD_MAX_BYTES) throw new Error("文件超过 100 MiB 上限，暂不支持下载");
      const textFormat = classifyTextFormat(a.name);
      const meta: PreviewMeta = {
        name: sanitizeDownloadName(a.name, "artifact.txt"),
        kind: "file",
        mime: textFormat === "markdown" ? "text/markdown" : "text/plain",
        bytes: data.length,
        originalBytes: data.length,
        truncated: false,
        version: digest(data),
      };
      return {
        meta,
        oneShot: true,
        read: async (pos, len) => data.subarray(pos, pos + len),
        close: async () => {},
        check: resolved.check,
      };
    }
    const originalBytes = Buffer.byteLength(a.text!), truncated = originalBytes > PREVIEW_LIMIT.text;
    // At most the text limit in code units is needed to produce its UTF-8 prefix.
    const raw = Buffer.from(a.text!.slice(0, PREVIEW_LIMIT.text)).subarray(0, PREVIEW_LIMIT.text);
    const data = Buffer.from(new TextDecoder("utf-8").decode(raw, { stream: truncated }));
    const meta: PreviewMeta = {
      name: a.name.slice(0, 256), kind: "text", mime: /\.(md|markdown)$/i.test(a.name) ? "text/markdown" : "text/plain",
      bytes: data.length, originalBytes, truncated, version: digest(data),
    };
    return { meta, read: async (pos, len) => data.subarray(pos, pos + len), close: async () => {}, check: resolved.check };
  }

  let { name, input, expected, hostedImage, imageOnly, oneShot } = resolved;
  const getContext = resolved.context;
  const localLink = !downloadMode && i.local === true && source.kind === "messageLink";
  const unrestrictedChatPath = isChatPreviewSource(source);
  const unsupported = (message: string) => localLink ? new SystemPreviewRequired(message) : new Error(message);

  let usingHostedSnapshot = source.kind === "chatImage";
  const localPath = (cwd: string) => resolve(cwd, normalizeToolPathInput(input));
  async function openSourceFile() {
    if (source.kind === "chatImage") {
      return { file: await open(input, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK), path: input };
    }
    if (source.kind === "messageImage" && hostedImage) {
      const snapshotPath = chatImagePath(i.dataDir, hostedImage.id);
      try {
        const file = await open(snapshotPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        usingHostedSnapshot = true;
        expected = hostedImage.id;
        if (hostedImage.name) name = hostedImage.name;
        return { file, path: snapshotPath };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // Fall back to the original path only when the hosted copy is missing on disk.
        hostedImage = undefined;
      }
    }
    const ctx = await getContext();
    if (unrestrictedChatPath) return openLocalReadableFile(localPath(ctx.cwd), downloadMode || localLink);
    return openCheckedFile(ctx, input, downloadMode);
  }

  const { file, path } = await openSourceFile();
  if (downloadMode) {
    let zipFile: FileHandle | undefined;
    let zipPath: string | undefined;
    let dirClosed = false;
    const closeAll = async () => {
      if (dirClosed) return;
      dirClosed = true;
      await zipFile?.close().catch(() => {});
      await file.close().catch(() => {});
      if (zipPath) await unlink(zipPath).catch(() => {});
    };
    try {
      const s = await file.stat();
      const sourceVersion = versionOf(s);
      const version = digest(sourceVersion);
      const checkSource = async () => {
        const ctx = await getContext();
        if (unrestrictedChatPath) await checkLocalReadablePath(localPath(ctx.cwd), path);
        else if (await allowedPath(ctx, input, ctx.roots) !== path) throw changed();
        if (versionOf(await stat(path)) !== sourceVersion || versionOf(await file.stat()) !== sourceVersion) throw changed();
      };

      if (s.isDirectory()) {
        const ctx = await getContext();
        const cacheDir = join(i.dataDir, "cache", "file-previews");
        await mkdir(cacheDir, { recursive: true, mode: 0o700 });
        zipPath = join(cacheDir, `${randomUUID()}.zip`);
        const built = await buildDirectoryZip(path, zipPath, {
          ...(unrestrictedChatPath ? {} : { roots: ctx.roots }),
          active: i.active,
        });
        if (!i.active()) throw new Error("文件下载已取消");
        zipFile = await open(zipPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
        const zipStat = await zipFile.stat();
        const zipVersion = versionOf(zipStat);
        const check = async () => {
          await checkSource();
          if (versionOf(await zipFile!.stat()) !== zipVersion) throw changed();
        };
        await check();
        const dirName = sanitizeDownloadName(name || basename(path), "folder");
        const meta: PreviewMeta = {
          kind: "archive",
          name: `${dirName}.zip`,
          mime: "application/zip",
          bytes: zipStat.size,
          originalBytes: built.totalBytes,
          truncated: false,
          version,
        };
        return {
          meta,
          check,
          close: closeAll,
          oneShot: true,
          read: (offset, length) => readAt(zipFile!, offset, length),
        };
      }

      if (!s.isFile()) throw new Error("只能读取普通文件或目录");
      if (s.size > DOWNLOAD_MAX_BYTES) throw new Error("文件超过 100 MiB 上限，暂不支持下载");
      if (expected) {
        const hash = createHash("sha256");
        for (let pos = 0; pos < s.size; pos += PREVIEW_CHUNK) {
          if (pos % (4 * PREVIEW_CHUNK) === 0) await checkSource();
          hash.update(await readAt(file, pos, Math.min(PREVIEW_CHUNK, s.size - pos)));
        }
        if (hash.digest("hex") !== expected) throw mismatch();
      }
      const head = await readPrefix(file, 16);
      const rawName = name || basename(path) || "download";
      const safeName = sanitizeDownloadName(rawName, "download");
      let mime = imageMime(head) ??
        (head.toString("ascii", 4, 8) === "ftyp" ? "video/mp4" :
          head.toString("latin1", 0, 5) === "%PDF-" ? "application/pdf" : inferMimeByExtension(rawName));
      if (mime === "application/octet-stream") {
        const prefix = await readPrefix(file, Math.min(s.size, PREVIEW_LIMIT.text));
        if (decodeUtf8Text(prefix, prefix.length < s.size) !== undefined) {
          mime = classifyTextFormat(rawName) === "markdown" ? "text/markdown" : "text/plain";
        }
      }
      await checkSource();
      const meta: PreviewMeta = {
        kind: "file",
        name: safeName,
        mime,
        bytes: s.size,
        originalBytes: s.size,
        truncated: false,
        version,
      };
      return {
        meta,
        check: checkSource,
        close: closeAll,
        oneShot: true,
        ...(expected ? { expected } : {}),
        read: (offset, length) => readAt(file, offset, length),
      };
    } catch (e) {
      await closeAll();
      throw e;
    }
  }

  try {
    const s = await file.stat();
    if (!s.isFile()) throw unsupported("只能读取普通文件");
    const version = digest(versionOf(s));
    const check = async () => {
      const ctx = await getContext();
      if (!usingHostedSnapshot) {
        if (unrestrictedChatPath) await checkLocalReadablePath(localPath(ctx.cwd), path);
        else if (await allowedPath(ctx, input, ctx.roots) !== path) throw changed();
      }
      if (versionOf(await stat(path)) !== versionOf(s) || versionOf(await file.stat()) !== versionOf(s)) throw changed();
    };
    const head = await readPrefix(file, 16), mime = imageMime(head);
    const mp4 = head.toString("ascii", 4, 8) === "ftyp";
    let data: Buffer | undefined;
    let directFilePath: string | undefined;
    const meta: PreviewMeta = { name: name.slice(0, 256), kind: "text", mime: "text/plain", bytes: s.size, originalBytes: s.size, truncated: false, version };
    const localDirectInline = i.local === true &&
      (source.kind === "messageImage" || source.kind === "markdownImage") &&
      (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp");
    if (mime) {
      if (s.size > PREVIEW_LIMIT.image) throw new Error("图片超过 8 MiB");
      if (localDirectInline) {
        let fullRaw: Buffer | undefined;
        if (expected) {
          const stamp = `${expected}:${versionOf(s)}`;
          if (!isVerifiedSnapshot(path, stamp)) {
            fullRaw = await readPrefix(file, s.size);
            if (fullRaw.length !== s.size || digest(fullRaw) !== expected) throw mismatch();
            rememberVerifiedSnapshot(path, stamp);
          }
        }
        let headerBytes = fullRaw ?? await readPrefix(file, Math.min(s.size, 64 * 1024));
        let dims: { width: number; height: number };
        try {
          dims = imageHeader(headerBytes);
        } catch (err) {
          if (mime === "image/jpeg" && headerBytes.length < s.size) {
            headerBytes = await readPrefix(file, s.size);
            dims = imageHeader(headerBytes);
          } else {
            throw err;
          }
        }
        if (!dims.width || !dims.height || dims.width * dims.height > 36_000_000) throw new Error("图片尺寸超出预览范围");
        if (mime === "image/webp" && headerBytes.length >= 21 && headerBytes.toString("ascii", 12, 16) === "VP8X" && ((headerBytes[20] ?? 0) & 2)) {
          throw new Error("暂不支持动态 WebP");
        }
        meta.kind = "image";
        meta.mime = mime;
        meta.bytes = s.size;
        directFilePath = path;
      } else {
        const raw = await readPrefix(file, s.size);
        if (expected && digest(raw) !== expected) throw mismatch();
        const dims = mime === "image/gif"
          ? (raw.length >= 10 ? { width: raw.readUInt16LE(6), height: raw.readUInt16LE(8) } : { width: 0, height: 0 })
          : imageHeader(raw);
        if (!dims.width || !dims.height || dims.width * dims.height > 36_000_000) throw new Error("图片尺寸超出预览范围");
        if (mime === "image/webp" && raw.toString("ascii", 12, 16) === "VP8X" && ((raw[20] ?? 0) & 2)) throw new Error("暂不支持动态 WebP");
        if (usingHostedSnapshot && (mime === "image/png" || mime === "image/jpeg" || mime === "image/webp") &&
            dims.width <= 2048 && dims.height <= 2048 && raw.length <= PREVIEW_LIMIT.image) {
          data = raw;
          meta.kind = "image";
          meta.mime = mime;
        } else {
          // Request re-encoding for GIF so a small animated input cannot pass through unchanged.
          const image = await i.images.prepare(Uint8Array.from(raw), mime === "image/gif" ? "application/octet-stream" : mime, { maxWidth: 2048, maxHeight: 2048, maxBytes: PREVIEW_LIMIT.image });
          if (!image || !["image/png", "image/jpeg", "image/webp"].includes(image.mimeType)) throw new Error("无法安全解码此图片");
          if (image.resized) meta.scaled = true;
          data = Buffer.from(image.data, "base64"); meta.kind = "image"; meta.mime = image.mimeType;
        }
      }
    } else if (imageOnly) {
      throw new Error("目标不是支持的图片格式");
    } else if (!usingHostedSnapshot && (mp4 || (ref.videoProfile === "linux" && await isPreviewWebm(file, head)))) {
      if (s.size > PREVIEW_LIMIT.video) throw new Error("视频超过 64 MiB");
      if (mp4) await checkPreviewMp4(file, s.size, ref.videoProfile);
      meta.kind = "video";
      meta.mime = mp4 ? "video/mp4" : "video/webm";
      if (expected) {
        const hash = createHash("sha256");
        for (let pos = 0; pos < s.size; pos += PREVIEW_CHUNK) {
          if (pos % (4 * PREVIEW_CHUNK) === 0) await check();
          hash.update(await readAt(file, pos, Math.min(PREVIEW_CHUNK, s.size - pos)));
        }
        if (hash.digest("hex") !== expected) throw mismatch();
      }
    } else {
      if (usingHostedSnapshot || head.toString("latin1", 0, 5) === "%PDF-") throw unsupported("不支持此文件格式");
      const bytes = await readPrefix(file, Math.min(s.size, PREVIEW_LIMIT.text));
      meta.truncated = bytes.length < s.size;
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: meta.truncated }); }
      catch { throw unsupported("不是可预览的 UTF-8 文本"); }
      if (CONTROL_CHAR_RE.test(text)) throw unsupported("不支持此文件格式");
      if (expected) {
        const hash = createHash("sha256").update(bytes);
        for (let pos = bytes.length; pos < s.size;) {
          await check();
          const part = await readAt(file, pos, Math.min(PREVIEW_CHUNK, s.size - pos)); hash.update(part); pos += part.length;
        }
        if (hash.digest("hex") !== expected) throw mismatch();
      }
      data = Buffer.from(text); meta.mime = /\.(md|markdown)$/i.test(name) ? "text/markdown" : "text/plain";
    }
    if (data) meta.bytes = data.length;
    await check();
    return {
      meta, check, close: () => file.close(),
      ...(meta.kind === "video" && expected ? { expected } : {}),
      ...(oneShot ? { oneShot: true } : {}),
      ...(directFilePath ? { directFilePath } : {}),
      read: async (offset, length) => data ? data.subarray(offset, offset + length) : readAt(file, offset, length),
    };
  } catch (e) { await file.close(); throw e; }
}
async function readAt(file: FileHandle, offset: number, length: number) {
  const b = Buffer.allocUnsafe(length);
  if ((await file.read(b, 0, length, offset)).bytesRead !== length) throw changed();
  return b;
}
