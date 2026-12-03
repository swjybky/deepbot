import { platform } from "nsh";
import { PREVIEW_OPEN_IN_SYSTEM, linkPath, parseMarkdownImageTarget, previewImageKey, previewLinkKey, type PreviewRef, type PreviewSource, type PreviewUpdate } from "../../../../packages/agent/src/protocol";
import { createMarkdownImageLoader } from "../../../../packages/agent/src/shared/inline-image-loader";
import { errorMessage } from "../../../../packages/agent/src/wire-values";
import type { MarkdownImageSource } from "../components/MarkdownImage";
import type { ScreenRect } from "../components/motion";
import { currentBot } from "./bots";
import { notify } from "./feedback";
import { runtime, revealMessageFile, openMessageFile, openExternal, viewFile, type MessageLinkAction } from "./runtime";
import { closeModal, openLibraryPreview } from "./ui";

const inlineImages = createMarkdownImageLoader(viewFile, 4);
export const enqueueInlineImage = inlineImages.enqueue;

export function fileRef(source: PreviewSource, botId = currentBot().id): PreviewRef {
  const s = runtime(), b = s.bots.find(b => b.id === botId);
  return { source, botId, ownerHostId: b?.homeHostId || s.localHost?.hostId || "", ownerEpoch: b?.ownerEpoch ?? 0 };
}
export function showFile(name: string, source: PreviewSource, sourceRect?: ScreenRect | null) {
  openLibraryPreview({ kind: "file", name, ref: fileRef(source) }, sourceRect);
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
export function markdownImageSourceForMessage(botId: string, messageId: string, ownerHostId?: string, ownerEpoch?: number): MarkdownImageSource {
  const base = ownerHostId !== undefined && ownerEpoch !== undefined
    ? { ownerHostId, botId, ownerEpoch }
    : fileRef({ kind: "messageImage", messageId, imageKey: "" }, botId);
  return inlineImages.sourceForMessage({
    ownerHostId: base.ownerHostId,
    botId: base.botId,
    ownerEpoch: base.ownerEpoch,
    messageId,
  });
}
export async function openMessageImagePreview(messageId: string, href: string, alt?: string) {
  const target = parseMarkdownImageTarget(href);
  if (target.kind !== "file") return;
  const botId = currentBot().id;
  try {
    const imageKey = await previewImageKey(href);
    if (!imageKey) return;
    if (currentBot().id === botId) {
      showFile(alt?.trim() || target.path.split(/[/\\]/).pop() || "图片", { kind: "messageImage", messageId, imageKey });
    }
  } catch {
    notify("error", "无法识别此图片引用");
  }
}
export async function openMessageLink(messageId: string, href: string, action: MessageLinkAction = "open") {
  const path = linkPath(href);
  if (!path) { if (action === "open" && /^https?:\/\//i.test(href)) await openExternal(href); return; }
  if (action === "reveal") { await revealMessageFile(messageId, path); return; }
  const botId = currentBot().id;
  try {
    const source = { kind: "messageLink" as const, messageId, linkKey: await previewLinkKey(href) };
    if (currentBot().id === botId)
      openLibraryPreview({ kind: "file", name: path.split(/[/\\]/).pop() || "文件", ref: fileRef(source, botId), systemPath: path });
  } catch { notify("error", "无法识别此文件引用"); }
}
