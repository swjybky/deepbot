/** Wire values shared by the two sidecars and the sidecar-less phone. No remote pathname or media URL. */
export const PREVIEW_CHUNK = 64 * 1024;
export const PREVIEW_WINDOW = 4;
export const PREVIEW_LIMIT = { image: 8 * 1024 * 1024, video: 64 * 1024 * 1024, text: 256 * 1024 };
export class SystemPreviewRequired extends Error {}
import type { PREVIEW_OPEN_IN_SYSTEM, PreviewMeta, PreviewRef } from "./protocol.ts";
export type { PreviewMeta, PreviewUpdate, PreviewState, PreviewRef, PreviewParentSource, PreviewSource, ViewedFile, MarkdownImageTarget } from "./protocol.ts";
export { PREVIEW_OPEN_IN_SYSTEM, linkPath, previewLinkKey, parseMarkdownImageTarget, previewImageKey } from "./protocol.ts";
export type PreviewPacket =
  | { kind: "preview.req"; requestId: string; ref: PreviewRef }
  | { kind: "preview.meta"; requestId: string; meta: PreviewMeta }
  | { kind: "preview.credit"; requestId: string; next: number }
  | { kind: "preview.done"; requestId: string; sha256: string }
  | { kind: "preview.ping"; requestId: string }
  | { kind: "preview.lease"; requestId: string }
  | { kind: "preview.cancel"; requestId: string }
  | { kind: "preview.error"; requestId: string; message: string; code?: typeof PREVIEW_OPEN_IN_SYSTEM };
const mimes = { video: ["video/mp4", "video/webm"], image: ["image/png", "image/jpeg", "image/webp"], text: ["text/plain", "text/markdown"] };
export function validMeta(m: PreviewMeta): boolean {
  return !!m && Object.hasOwn(mimes, m.kind) && mimes[m.kind].includes(m.mime) && typeof m.name === "string" && m.name.length <= 256 &&
    typeof m.truncated === "boolean" && (!m.truncated || m.kind === "text") && typeof m.version === "string" && m.version.length <= 128 &&
    Number.isSafeInteger(m.originalBytes) && m.originalBytes >= 0 && Number.isSafeInteger(m.bytes) &&
    m.bytes >= (m.kind === "text" ? 0 : 1) && m.bytes <= PREVIEW_LIMIT[m.kind] &&
    (m.kind !== "video" || m.originalBytes === m.bytes);
}
export const previewChunks = (m: PreviewMeta) => Math.ceil(m.bytes / PREVIEW_CHUNK);

