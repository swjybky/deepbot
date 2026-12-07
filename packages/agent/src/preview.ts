/** Wire values shared by the two sidecars and the sidecar-less phone. No remote pathname or media URL. */
export const PREVIEW_CHUNK = 64 * 1024;
export const PREVIEW_WINDOW = 4;
export const DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const ARCHIVE_MAX_FILES = 2000;
export const ARCHIVE_MAX_BYTES = 100 * 1024 * 1024;
export const ARCHIVE_MAX_DEPTH = 32;
export const PREVIEW_LIMIT = {
  image: 8 * 1024 * 1024,
  video: 64 * 1024 * 1024,
  text: 256 * 1024,
  file: DOWNLOAD_MAX_BYTES,
  archive: ARCHIVE_MAX_BYTES,
};
export class SystemPreviewRequired extends Error {}
export class PreviewReleasedError extends Error {
  constructor(message = "预览已关闭") {
    super(message);
    this.name = "PreviewReleasedError";
  }
}
import type { FileInspectResult, PREVIEW_OPEN_IN_SYSTEM, PreviewMeta, PreviewRef } from "./protocol.ts";
export type { FileInspectResult, FileTextFormat, PreviewMeta, PreviewUpdate, PreviewState, PreviewRef, PreviewParentSource, PreviewSource, ViewedFile, MarkdownImageTarget } from "./protocol.ts";
export { PREVIEW_OPEN_IN_SYSTEM, classifyTextFormat, sanitizeDownloadName, linkPath, previewLinkKey, parseMarkdownImageTarget, previewImageKey } from "./protocol.ts";
export type PreviewPacket =
  | { kind: "preview.req"; requestId: string; ref: PreviewRef }
  | { kind: "preview.meta"; requestId: string; meta: PreviewMeta }
  | { kind: "preview.credit"; requestId: string; next: number }
  | { kind: "preview.done"; requestId: string; sha256: string }
  | { kind: "preview.ping"; requestId: string }
  | { kind: "preview.lease"; requestId: string }
  | { kind: "preview.cancel"; requestId: string }
  | { kind: "preview.error"; requestId: string; message: string; code?: typeof PREVIEW_OPEN_IN_SYSTEM }
  | { kind: "preview.inspect.req"; requestId: string; ref: PreviewRef }
  | { kind: "preview.inspect.res"; requestId: string; info?: FileInspectResult; error?: string };
const mimes = { video: ["video/mp4", "video/webm"], image: ["image/png", "image/jpeg", "image/webp"], text: ["text/plain", "text/markdown"] };
const DOWNLOAD_MIME_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
export function validMeta(m: PreviewMeta): boolean {
  if (!m || typeof m.name !== "string" || m.name.length > 256 || typeof m.truncated !== "boolean" ||
    typeof m.version !== "string" || m.version.length > 128 ||
    !Number.isSafeInteger(m.originalBytes) || m.originalBytes < 0 ||
    !Number.isSafeInteger(m.bytes) || typeof m.mime !== "string") {
    return false;
  }
  if (m.kind === "file") {
    return !m.truncated && m.mime.length <= 128 && DOWNLOAD_MIME_RE.test(m.mime) &&
      m.bytes >= 0 && m.bytes <= PREVIEW_LIMIT.file && m.originalBytes === m.bytes;
  }
  if (m.kind === "archive") {
    return !m.truncated && m.mime === "application/zip" &&
      m.bytes >= 22 && m.bytes <= PREVIEW_LIMIT.archive;
  }
  return Object.hasOwn(mimes, m.kind) && mimes[m.kind].includes(m.mime) &&
    (!m.truncated || m.kind === "text") &&
    m.bytes >= (m.kind === "text" ? 0 : 1) && m.bytes <= PREVIEW_LIMIT[m.kind] &&
    (m.kind !== "video" || m.originalBytes === m.bytes);
}
export function validFileInspectResult(v: unknown): v is FileInspectResult {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  if (typeof r.name !== "string" || !r.name || r.name.length > 256) return false;
  if (typeof r.downloadName !== "string" || !r.downloadName || r.downloadName.length > 256) return false;
  if (r.entryType !== "file" && r.entryType !== "directory") return false;
  if (r.previewKind !== undefined) {
    if (r.entryType === "directory") return false;
    if (r.previewKind !== "image" && r.previewKind !== "video" && r.previewKind !== "text") return false;
  }
  if (r.textFormat !== undefined) {
    if (r.previewKind !== "text") return false;
    if (r.textFormat !== "markdown" && r.textFormat !== "json" && r.textFormat !== "code" && r.textFormat !== "text") return false;
  }
  if (typeof r.mime !== "string" || r.mime.length > 128 || !DOWNLOAD_MIME_RE.test(r.mime)) return false;
  if (typeof r.bytes !== "number" || !Number.isSafeInteger(r.bytes) || r.bytes < 0) return false;
  if (r.fileCount !== undefined && (typeof r.fileCount !== "number" || !Number.isSafeInteger(r.fileCount) || r.fileCount < 0)) return false;
  if (typeof r.downloadable !== "boolean") return false;
  if (r.downloadBlockedReason !== undefined && (typeof r.downloadBlockedReason !== "string" || r.downloadBlockedReason.length > 512)) return false;
  return true;
}
export const previewChunks = (m: PreviewMeta) => Math.ceil(m.bytes / PREVIEW_CHUNK);

