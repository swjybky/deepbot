import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { marked, type Token } from "marked";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { allowedPath, normalizeToolPathInput } from "../policy/gate.ts";
import { linkPath, parseMarkdownImageTarget, PREVIEW_CHUNK, PREVIEW_LIMIT, SystemPreviewRequired, type PreviewMeta, type PreviewParentSource, type PreviewRef } from "../preview.ts";
import type { Bot, HostedMessageImage, Message } from "../protocol.ts";
import type { Ledger } from "../work/ledger.ts";
import { checkLocalReadablePath, imageMime, openCheckedFile, openLocalReadableFile, readPrefix, type ArtifactFileContext } from "./artifact-files.ts";
import { chatImagePath, imageHeader, storedChatImageId } from "./chat-images.ts";
import { checkPreviewMp4 } from "./preview-mp4.ts";
import { isPreviewWebm } from "./preview-webm.ts";

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const changed = () => new Error("文件或读取授权已变化，请重新打开");
const mismatch = () => new Error("交付后文件已变化，校验未通过");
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
      else if (["heading","paragraph","blockquote","list_item","text","strong","em","del"].includes(t.type) && "tokens" in t && t.tokens) links(t.tokens, depth + 1);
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
      else if (["heading","paragraph","blockquote","list_item","text","strong","em","del","link"].includes(t.type) && "tokens" in t && t.tokens) images(t.tokens, depth + 1);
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
export type PreviewReader = { meta: PreviewMeta; read(offset: number, length: number): Promise<Buffer>;
  check(): Promise<void>; close(): Promise<void>; expected?: string; oneShot?: boolean };
type Inputs = {
  ref: PreviewRef; hostId: string; dataDir: string; images: ImageProcessor;
  local?: boolean | undefined;
  guest?: boolean | undefined;
  active(): boolean; ledger(): Promise<Readonly<Ledger>>; message(id: string, thread: string): Promise<Message | undefined>;
  roots(bot: Bot, l: Readonly<Ledger>): string[]; assertOwner(bot: Bot): void;
};
export async function openPreviewSource(i: Inputs): Promise<PreviewReader> {
  const { ref, hostId } = i, source = ref.source;
  const localLink = i.local === true && source.kind === "messageLink";
  const localChatPath = localLink || (i.local === true && source.kind === "messageImage");
  const unsupported = (message: string) => localLink ? new SystemPreviewRequired(message) : new Error(message);
  if (ref.ownerHostId !== hostId) throw changed();
  async function owner() {
    const l = await i.ledger(), b = l.data.bots.find(b => b.id === ref.botId);
    if (!i.active() || !b || b.hidden || (b.homeHostId && b.homeHostId !== hostId) || (b.placement && b.placement !== "active") ||
       (b.ownerEpoch ?? 0) !== ref.ownerEpoch) throw changed();
    i.assertOwner(b); return { l, b };
  }
  const versionOf = (info: Stats) => [info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs].join("/");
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
    const parentCtx: ArtifactFileContext = { cwd: start.b.workspace, roots: i.roots(start.b, start.l), settings: start.l.data.settings };
    const opened = await openCheckedFile(parentCtx, parentInput);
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
          const ctx: ArtifactFileContext = { cwd: b.workspace, roots: i.roots(b, l), settings: l.data.settings };
          if (await allowedPath(ctx, parentInput, ctx.roots) !== resolvedPath) throw changed();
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
      if (a.text === undefined) throw new Error("该产物没有可预览的正文");
      const originalBytes = Buffer.byteLength(a.text), truncated = originalBytes > PREVIEW_LIMIT.text;
      // At most the text limit in code units is needed to produce its UTF-8 prefix.
      const raw = Buffer.from(a.text.slice(0, PREVIEW_LIMIT.text)).subarray(0, PREVIEW_LIMIT.text);
      const data = Buffer.from(new TextDecoder("utf-8").decode(raw, { stream: truncated }));
      const meta: PreviewMeta = { name: a.name.slice(0, 256), kind: "text", mime: /\.(md|markdown)$/i.test(a.name) ? "text/markdown" : "text/plain",
        bytes: data.length, originalBytes, truncated, version: digest(data) };
      return { meta, read: async (pos, len) => data.subarray(pos, pos + len), close: async () => {},
        check: async () => { const { l } = await owner(), current = l.data.artifacts.find(x => x.id === a.id);
          if (!current || current.path || current.text !== a.text || !l.data.works.some(w => w.id === current.workId && w.ownerBotId === ref.botId)) throw changed(); } };
    }
    name = basename(a.path); input = a.path; expected = a.hash;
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
      // Cross-account guests may only read hosted snapshots captured from policy-allowed roots.
      if (candidate && candidateId && (!i.guest || candidate.source === "roots")) {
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
        (source.kind === "messageImage" && hostedImage && (m.hostedImages?.[source.imageKey]?.id !== hostedImage.id || (i.guest && m.hostedImages?.[source.imageKey]?.source !== "roots"))))) throw changed();
      if (source.kind === "messageImage" && m.workId) {
        const w = l.data.works.find(w => w.id === m.workId && w.ownerBotId === b.id);
        if (w) cwd = w.cwd;
      }
    }
    return { cwd, roots: i.roots(b, l), settings: l.data.settings };
  }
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
    const ctx = await context();
    if (localChatPath) return openLocalReadableFile(localPath(ctx.cwd), localLink);
    return openCheckedFile(ctx, input);
  }
  const { file, path } = await openSourceFile();
  try {
    const s = await file.stat();
    if (!s.isFile()) throw unsupported("只能读取普通文件");
    const version = digest(versionOf(s));
    const check = async () => {
      const ctx = await context();
      if (!usingHostedSnapshot) {
        if (localChatPath) await checkLocalReadablePath(localPath(ctx.cwd), path);
        else if (await allowedPath(ctx, input, ctx.roots) !== path) throw changed();
      }
      if (versionOf(await stat(path)) !== versionOf(s) || versionOf(await file.stat()) !== versionOf(s)) throw changed();
    };
    const head = await readPrefix(file, 16), mime = imageMime(head);
    const mp4 = head.toString("ascii", 4, 8) === "ftyp";
    let data: Buffer | undefined;
    const meta: PreviewMeta = { name: name.slice(0, 256), kind: "text", mime: "text/plain", bytes: s.size, originalBytes: s.size, truncated: false, version };
    if (mime) {
      if (s.size > PREVIEW_LIMIT.image) throw new Error("图片超过 8 MiB");
      const raw = await readPrefix(file, s.size);
      if (expected && digest(raw) !== expected) throw mismatch();
      const dims = mime === "image/gif" ? { width: raw.readUInt16LE(6), height: raw.readUInt16LE(8) } : imageHeader(raw);
      if (!dims.width || !dims.height || dims.width * dims.height > 36_000_000) throw new Error("图片尺寸超出预览范围");
      if (mime === "image/webp" && raw.toString("ascii", 12, 16) === "VP8X" && ((raw[20] ?? 0) & 2)) throw new Error("暂不支持动态 WebP");
      // Request re-encoding for GIF so a small animated input cannot pass through unchanged.
      const image = await i.images.prepare(Uint8Array.from(raw), mime === "image/gif" ? "application/octet-stream" : mime, { maxWidth: 2048, maxHeight: 2048, maxBytes: PREVIEW_LIMIT.image });
      if (!image || !["image/png","image/jpeg","image/webp"].includes(image.mimeType)) throw new Error("无法安全解码此图片");
      if (image.resized) meta.scaled = true;
      data = Buffer.from(image.data, "base64"); meta.kind = "image"; meta.mime = image.mimeType;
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
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) throw unsupported("不支持此文件格式");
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
    return { meta, check, close: () => file.close(), ...(meta.kind === "video" && expected ? { expected } : {}), ...(oneShot ? { oneShot: true } : {}),
      read: async (offset, length) => data ? data.subarray(offset, offset + length) : readAt(file, offset, length) };
  } catch (e) { await file.close(); throw e; }
}
async function readAt(file: FileHandle, offset: number, length: number) {
  const b = Buffer.allocUnsafe(length);
  if ((await file.read(b, 0, length, offset)).bytesRead !== length) throw changed();
  return b;
}
