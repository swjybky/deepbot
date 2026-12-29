import { platform } from "nsh";
import { TextView, type TextViewBlock, type TextViewInline } from "nsh/base";
import { PREVIEW_OPEN_IN_SYSTEM, linkPath, parseMarkdownImageTarget, previewImageKey, previewLinkKey, type ChatImage, type FileInspectResult, type PreviewRef, type PreviewSource, type PreviewUpdate } from "../../../../packages/agent/src/protocol";
import { createMarkdownImageLoader } from "../../../../packages/agent/src/shared/inline-image-loader";
import { errorMessage } from "../../../../packages/agent/src/wire-values";
import type { MarkdownImageSource } from "../components/MarkdownImage";
import { keepLineBreaks } from "../components/markdown-table";
import type { ScreenRect } from "../components/motion";
import { pickSaveFile } from "../services/folder-picker";
import { canOpenLocalFileWithDefaultApp, openLocalFileWithDefaultApp, type LocalFileAccessOptions } from "../services/local-file";
import { currentBot, currentMessages } from "./bots";
import { notify } from "./feedback";
import { runtime, rtLocalHost, revealMessageFile, openMessageFile, openExternal, viewFile, inspectFile, downloadFile, type MessageLinkAction } from "./runtime";
import type { ChatMessage } from "./types";
import { closeModal, libraryPreview, openLibraryPreview, type PreviewGallery, type PreviewGalleryItem } from "./ui";

const inlineImages = createMarkdownImageLoader(viewFile, {
  maxConcurrent: 4,
  localMaxConcurrent: 8,
  isLocal: (ref) => {
    const localHostId = rtLocalHost()?.hostId;
    return Boolean(localHostId && ref.ownerHostId === localHostId);
  },
  deferDrain: true,
});
export const enqueueInlineImage = inlineImages.enqueue;
let previewOpenSeq = 0;

export function fileRef(source: PreviewSource, botId = currentBot().id): PreviewRef {
  const s = runtime(), b = s.bots.find(b => b.id === botId);
  return { source, botId, ownerHostId: b?.homeHostId || s.localHost?.hostId || "", ownerEpoch: b?.ownerEpoch ?? 0 };
}
export function showFile(name: string, source: PreviewSource, sourceRect?: ScreenRect | null) {
  ++previewOpenSeq;
  openLibraryPreview({ kind: "file", name, ref: fileRef(source) }, sourceRect);
}

export type ExtractedMarkdownFileImage = {
  src: string;
  alt: string;
  path: string;
};

/** Extracts local/file-target Markdown images in rendered document order. */
export function extractMarkdownFileImages(markdown: string): ExtractedMarkdownFileImage[] {
  if (!markdown.includes("![")) return [];
  let doc;
  try {
    doc = TextView.parse(keepLineBreaks(markdown));
  } catch {
    return [];
  }
  const images: ExtractedMarkdownFileImage[] = [];

  const visitInlines = (inlines: readonly TextViewInline[]) => {
    for (const inline of inlines) {
      switch (inline.type) {
        case "image": {
          const target = parseMarkdownImageTarget(inline.src);
          if (target.kind === "file") images.push({ src: inline.src, alt: inline.alt ?? "", path: target.path });
          break;
        }
        case "strong":
        case "emphasis":
        case "strikethrough":
        case "underline":
        case "superscript":
        case "subscript":
        case "small":
        case "highlight":
        case "link":
          visitInlines(inline.content);
          break;
        case "custom":
          if (inline.content) visitInlines(inline.content);
          if (inline.children) visitBlocks(inline.children);
          break;
        default:
          break;
      }
    }
  };

  const visitBlocks = (blocks: readonly TextViewBlock[]) => {
    for (const block of blocks) {
      switch (block.type) {
        case "paragraph":
        case "heading":
          visitInlines(block.content);
          break;
        case "blockquote":
          visitBlocks(block.children);
          break;
        case "list":
          for (const item of block.items) visitBlocks(item.children);
          break;
        case "table":
          for (const cell of block.head) visitInlines(cell.content);
          if (block.rows) {
            for (const row of block.rows) {
              for (const cell of row) visitInlines(cell.content);
            }
          }
          break;
        case "details":
          visitInlines(block.summary);
          visitBlocks(block.children);
          break;
        case "custom":
          if (block.content) visitInlines(block.content);
          if (block.children) visitBlocks(block.children);
          break;
        default:
          break;
      }
    }
  };

  visitBlocks(doc.blocks);
  if (doc.footnotes) {
    for (const note of doc.footnotes) visitBlocks(note.children);
  }
  return images;
}

/** Collects previewable images in chronological message order for gallery navigation. */
export async function collectConversationImages(messages: readonly ChatMessage[], botId: string): Promise<PreviewGalleryItem[]> {
  const items: PreviewGalleryItem[] = [];
  for (const message of messages) {
    if (message.images?.length) {
      for (const img of message.images) {
        items.push({
          ref: fileRef({ kind: "chatImage", messageId: message.id, imageId: img.id }, botId),
          name: img.name || "图片",
        });
      }
    }
    if (message.role === "assistant" && message.text.includes("![")) {
      const mdImages = extractMarkdownFileImages(message.text);
      if (!mdImages.length) continue;
      const keys = await Promise.all(mdImages.map(img => previewImageKey(img.src).catch(() => "")));
      const seenKeys = new Set<string>();
      for (let i = 0; i < mdImages.length; i++) {
        const img = mdImages[i]!;
        const imageKey = keys[i];
        if (!imageKey || seenKeys.has(imageKey)) continue;
        seenKeys.add(imageKey);
        items.push({
          ref: fileRef({ kind: "messageImage", messageId: message.id, imageKey }, botId),
          name: img.alt.trim() || img.path.split(/[/\\]/).pop() || "图片",
        });
      }
    }
  }
  return items;
}

function previewItemKey(source: PreviewSource): string {
  if (source.kind === "chatImage") return `chatImage:${source.messageId}:${source.imageId}`;
  if (source.kind === "messageImage") return `messageImage:${source.messageId}:${source.imageKey}`;
  return "";
}

async function openConversationImageGallery(
  botId: string,
  openSeq: number,
  messages: readonly ChatMessage[],
  fallbackRef: PreviewRef,
  fallbackName: string,
  sourceRect?: ScreenRect | null,
) {
  const items = await collectConversationImages(messages, botId);
  if (openSeq !== previewOpenSeq || currentBot().id !== botId) return;
  const targetKey = previewItemKey(fallbackRef.source);
  const matchedIndex = targetKey ? items.findIndex(item => previewItemKey(item.ref.source) === targetKey) : -1;
  const gallery: PreviewGallery = matchedIndex >= 0
    ? { items, index: matchedIndex }
    : { items: [{ ref: fallbackRef, name: fallbackName }], index: 0 };
  const current = gallery.items[gallery.index]!;
  openLibraryPreview({ kind: "file", name: current.name, ref: current.ref, gallery }, sourceRect);
}

export async function openChatImagePreview(messageId: string, image: ChatImage, sourceRect?: ScreenRect | null): Promise<void> {
  const botId = currentBot().id;
  const messages = currentMessages();
  const openSeq = ++previewOpenSeq;
  const fallbackName = image.name || "图片";
  const fallbackRef = fileRef({ kind: "chatImage", messageId, imageId: image.id }, botId);
  await openConversationImageGallery(botId, openSeq, messages, fallbackRef, fallbackName, sourceRect);
}

export function viewDirectFile(ref: PreviewRef, update: PreviewUpdate, systemPath?: string) {
  const source = ref.source;
  if (!systemPath || source.kind !== "messageLink" || platform.os === "web" || ref.ownerHostId !== runtime().localHost?.hostId)
    return viewFile(ref, update);
  let active = true;
  let opening = false;
  const stop = viewFile(ref, state => {
    if (opening) return;
    if (state.status !== "error" || state.code !== PREVIEW_OPEN_IN_SYSTEM) {
      update(state);
      return;
    }
    opening = true;
    void openMessageFile(source.messageId, systemPath).then(
      () => { if (active) closeModal(); },
      error => { if (active) update({ status: "error", message: `无法打开文件：${errorMessage(error)}` }); },
    );
  });
  return () => { active = false; stop(); };
}
export function markdownImageSourceForParent(parentRef: PreviewRef): MarkdownImageSource | undefined {
  return inlineImages.sourceForParent(parentRef);
}
export function markdownImageSourceForMessage(
  botId: string,
  messageId: string,
  ownerHostId?: string,
  ownerEpoch?: number,
  priority?: number,
): MarkdownImageSource {
  const base = ownerHostId !== undefined && ownerEpoch !== undefined
    ? { ownerHostId, botId, ownerEpoch }
    : fileRef({ kind: "messageImage", messageId, imageKey: "" }, botId);
  return inlineImages.sourceForMessage({
    ownerHostId: base.ownerHostId,
    botId: base.botId,
    ownerEpoch: base.ownerEpoch,
    messageId,
    ...(priority === undefined ? {} : { priority }),
  });
}
export async function openMessageImagePreview(messageId: string, href: string, alt?: string) {
  const target = parseMarkdownImageTarget(href);
  if (target.kind !== "file") return;
  const botId = currentBot().id;
  const messages = currentMessages();
  const openSeq = ++previewOpenSeq;
  try {
    const imageKey = await previewImageKey(href);
    if (!imageKey || openSeq !== previewOpenSeq || currentBot().id !== botId) return;
    const fallbackName = alt?.trim() || target.path.split(/[/\\]/).pop() || "图片";
    const fallbackRef = fileRef({ kind: "messageImage", messageId, imageKey }, botId);
    await openConversationImageGallery(botId, openSeq, messages, fallbackRef, fallbackName);
  } catch {
    if (openSeq === previewOpenSeq) notify("error", "无法识别此图片引用");
  }
}
export async function downloadPreviewRef(ref: PreviewRef): Promise<void> {
  let info: FileInspectResult;
  try {
    info = await inspectFile(ref);
  } catch (error) {
    notify("error", errorMessage(error));
    return;
  }
  if (!info.downloadable) {
    notify("error", info.downloadBlockedReason || "暂不支持下载该文件");
    return;
  }
  let destPath: string | null;
  try {
    destPath = await pickSaveFile(
      info.entryType === "directory" ? "保存文件夹压缩包" : "下载到本地",
      info.downloadName,
    );
  } catch (error) {
    notify("error", `选择保存位置失败：${errorMessage(error)}`);
    return;
  }
  if (!destPath) return;

  const toastId = `download-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  notify(
    "info",
    info.entryType === "directory"
      ? `正在打包并下载 ${info.downloadName}…`
      : `正在下载 ${info.downloadName}…`,
    toastId,
  );
  try {
    const { promise } = downloadFile(ref, destPath);
    const result = await promise;
    notify("success", `已保存到 ${result.path}`, toastId);
  } catch (error) {
    notify("error", `下载失败：${errorMessage(error)}`, toastId);
  }
}

export async function downloadMessageLink(messageId: string, href: string): Promise<void> {
  const path = linkPath(href);
  if (!path) {
    notify("error", "无法识别此文件引用");
    return;
  }
  const botId = currentBot().id;
  let linkKey: string;
  try {
    linkKey = await previewLinkKey(href);
  } catch {
    notify("error", "无法识别此文件引用");
    return;
  }
  await downloadPreviewRef(fileRef({ kind: "messageLink", messageId, linkKey }, botId));
}

export function isLocalPreviewRef(ref: PreviewRef): boolean {
  if (platform.os === "web") return false;
  const localHostId = runtime().localHost?.hostId;
  return Boolean(localHostId && ref.ownerHostId === localHostId);
}

export function canOpenMessageLinkWithDefaultApp(href: string): boolean {
  if (platform.os === "web" || currentBot().isRemote) return false;
  const path = linkPath(href);
  if (!path) return false;
  return canOpenLocalFileWithDefaultApp(path, { isRemote: false });
}

export async function openLocalFileWithFeedback(
  path: string,
  options?: LocalFileAccessOptions,
): Promise<boolean> {
  const result = await openLocalFileWithDefaultApp(path, options);
  if (!result.ok) {
    notify("error", result.message || "无法使用默认应用打开文件");
    return false;
  }
  return true;
}

export function resolvePreviewDefaultAppAction(identity: string): (() => void) | undefined {
  if (platform.os === "web") return undefined;
  const entry = libraryPreview();
  if (!entry) return undefined;
  if (entry.kind === "file" && JSON.stringify(entry.ref) === identity) {
    const targetPath = entry.systemPath;
    if (!targetPath || !isLocalPreviewRef(entry.ref)) return undefined;
    if (!canOpenLocalFileWithDefaultApp(targetPath, { isRemote: false })) return undefined;
    return () => { void openLocalFileWithFeedback(targetPath, { isRemote: false }); };
  }
  if (entry.kind === "artifact" && entry.item.id === identity) {
    const targetPath = entry.item.path;
    if (!targetPath || currentBot().isRemote) return undefined;
    if (!canOpenLocalFileWithDefaultApp(targetPath, { isRemote: false })) return undefined;
    return () => { void openLocalFileWithFeedback(targetPath, { isRemote: false }); };
  }
  return undefined;
}

export async function openMessageLink(messageId: string, href: string, action: MessageLinkAction = "open") {
  const path = linkPath(href);
  if (!path) {
    if (action === "open-default") {
      notify("error", "远端电脑上的文件无法使用本机默认应用打开");
      return;
    }
    if (action === "open" && /^https?:\/\//i.test(href)) await openExternal(href);
    return;
  }
  if (action === "open-default") {
    await openLocalFileWithFeedback(path, { isRemote: Boolean(currentBot().isRemote) });
    return;
  }
  if (action === "reveal") { await revealMessageFile(messageId, path); return; }
  if (action === "download") { await downloadMessageLink(messageId, href); return; }
  const botId = currentBot().id;
  const openSeq = ++previewOpenSeq;
  try {
    const source = { kind: "messageLink" as const, messageId, linkKey: await previewLinkKey(href) };
    if (openSeq === previewOpenSeq && currentBot().id === botId)
      openLibraryPreview({ kind: "file", name: path.replace(/[/\\]+$/, "").split(/[/\\]/).pop() || "文件", ref: fileRef(source, botId), systemPath: path });
  } catch {
    if (openSeq === previewOpenSeq) notify("error", "无法识别此文件引用");
  }
}
