import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { canonical, normalizeToolPathInput, within } from "../policy/gate.ts";
import { parseMarkdownImageTarget, PREVIEW_LIMIT } from "../preview.ts";
import type { HostedMessageImage, HostedMessageImageSource } from "../protocol.ts";
import { isRecord, string } from "../wire-values.ts";
import { imageMime, readPrefix, resolveLocalReadablePath } from "./artifact-files.ts";
import { imageHeader } from "./chat-images.ts";
import { extractMarkdownImageTargets } from "./preview-source.ts";

const MAX_HOSTED_MESSAGE_IMAGES = 24;
const MAX_HOSTED_PIXELS = 36_000_000;
const MAX_COLLECTED_PATHS = 256;
const MAX_SCAN_TEXT = 256 * 1024;
const MAX_VALUE_DEPTH = 6;

/** Tools whose outputs contain untrusted external or historical text and must never authorize out-of-root paths. */
const UNTRUSTED_PATH_TOOLS = new Set([
  "web_read",
  "search_web",
  "read_url_content",
  "history_search",
]);

const PATH_FIELD_KEYS = new Set([
  "path",
  "filepath",
  "file_path",
  "outputpath",
  "output_path",
  "fulloutputpath",
  "dest",
  "destination",
  "imagepath",
  "image_path",
  "uri",
  "file",
  "target",
  "savedpath",
  "saved_path",
]);

const PRODUCE_ARG_TOOL_RE =
  /^(?:write|write_file|edit|edit_file|bash|run_command|codemode|connector_call|call_mcp_tool|mcp_|send_image|sendimage|screenshot|capture|image)/i;
const IMAGE_TOOL_NAME_RE = /(?:screenshot|capture|image|render|export|save|plot|chart|draw|browse)/i;

const IMAGE_PATH_IN_QUOTES_RE = /["'`<]((?:file:\/\/\/?|\/|[A-Za-z]:[/\\]|\.\.?[/\\])[^"'`<>\r\n\0]{1,512}?\.(?:png|jpe?g|webp|gif))["'`>]/gi;
const IMAGE_PATH_BARE_RE = /(?:^|[\s([{:;,=：，。！？（）【】「」『』；、])((?:file:\/\/\/?|\/|[A-Za-z]:[/\\]|\.\.?[/\\])[^\s"'`<>()[\]{},;=：，。！？（）【】「」『』；、\0]{1,512}?\.(?:png|jpe?g|webp|gif))(?=$|[\s)\]}:;,.!?：，。！？（）【】「」『』；、])/gi;
const FILE_URL_RE = /file:\/\/(?:localhost)?\/[^\s"'`<>()[\]{},;：，。！？（）【】「」『』；、\0]{1,512}/gi;

function normalizeToolName(name: string): string {
  const trimmed = name.trim();
  const sepIdx = Math.max(trimmed.lastIndexOf("__"), trimmed.lastIndexOf("/"), trimmed.lastIndexOf(":"));
  return (sepIdx >= 0 ? trimmed.slice(sepIdx + (trimmed[sepIdx] === "_" ? 2 : 1)) : trimmed).toLowerCase();
}

function isUntrustedPathTool(name: string): boolean {
  const normalized = normalizeToolName(name);
  return UNTRUSTED_PATH_TOOLS.has(name.toLowerCase()) || UNTRUSTED_PATH_TOOLS.has(normalized);
}

function shouldInspectToolArgs(name: string): boolean {
  const normalized = normalizeToolName(name);
  return PRODUCE_ARG_TOOL_RE.test(name) || PRODUCE_ARG_TOOL_RE.test(normalized) || IMAGE_TOOL_NAME_RE.test(normalized);
}

function addCandidatePath(raw: string, out: Set<string>): void {
  if (out.size >= MAX_COLLECTED_PATHS) return;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.length > 1024) return;
  const parsed = parseMarkdownImageTarget(trimmed);
  if (parsed.kind === "file") {
    out.add(parsed.path);
    return;
  }
  const normalized = normalizeToolPathInput(trimmed);
  if (normalized && !normalized.includes("\0") && (isAbsolute(normalized) || normalized.startsWith("./") || normalized.startsWith("../"))) {
    out.add(normalized);
  }
}

export function extractImagePathsFromText(text: string, out: Set<string> = new Set()): Set<string> {
  if (!text || out.size >= MAX_COLLECTED_PATHS) return out;
  const slice = text.length > MAX_SCAN_TEXT ? text.slice(0, MAX_SCAN_TEXT) : text;
  if (slice.includes("![")) {
    for (const target of extractMarkdownImageTargets(slice)) {
      addCandidatePath(target.path, out);
    }
  }
  for (const match of slice.matchAll(IMAGE_PATH_IN_QUOTES_RE)) {
    if (match[1]) addCandidatePath(match[1], out);
  }
  for (const match of slice.matchAll(IMAGE_PATH_BARE_RE)) {
    if (match[1]) addCandidatePath(match[1], out);
  }
  for (const match of slice.matchAll(FILE_URL_RE)) {
    if (match[0]) addCandidatePath(match[0], out);
  }
  return out;
}

function extractPathsFromValue(
  value: unknown,
  out: Set<string>,
  textOut?: string[],
  depth = 0,
): void {
  if (depth > MAX_VALUE_DEPTH || value === null || value === undefined || out.size >= MAX_COLLECTED_PATHS) return;
  if (typeof value === "string") {
    if (textOut && value.trim()) textOut.push(value.length > MAX_SCAN_TEXT ? value.slice(0, MAX_SCAN_TEXT) : value);
    extractImagePathsFromText(value, out);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractPathsFromValue(item, out, textOut, depth + 1);
      if (out.size >= MAX_COLLECTED_PATHS) return;
    }
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (PATH_FIELD_KEYS.has(key.toLowerCase()) && typeof entry === "string") {
      addCandidatePath(entry, out);
    }
    extractPathsFromValue(entry, out, textOut, depth + 1);
    if (out.size >= MAX_COLLECTED_PATHS) return;
  }
}

export type ToolCallPathInput = {
  name: string;
  rawInput?: unknown;
  locations?: unknown;
  output?: unknown;
  isError?: boolean;
};

export function extractProducedPathsFromToolCall(call: ToolCallPathInput): { paths: string[]; outputTexts: string[] } {
  if (call.isError || isUntrustedPathTool(call.name)) return { paths: [], outputTexts: [] };
  const paths = new Set<string>();
  const outputTexts: string[] = [];
  if (call.locations !== undefined) extractPathsFromValue(call.locations, paths, outputTexts);
  if (call.output !== undefined) extractPathsFromValue(call.output, paths, outputTexts);
  if (call.rawInput !== undefined && shouldInspectToolArgs(call.name)) {
    extractPathsFromValue(call.rawInput, paths, outputTexts);
  }
  return { paths: [...paths], outputTexts };
}

export function extractTurnEvidenceFromPiEntries(entries: readonly EntryRecord[]): {
  producedPaths: string[];
  outputTexts: string[];
  referencedWorkIds: string[];
} {
  let start = 0;
  for (let idx = entries.length - 1; idx >= 0; idx--) {
    if (entries[idx]?.kind === "im.batch") {
      start = idx;
      break;
    }
  }
  const slice = entries.slice(start);
  const callsById = new Map<string, { name: string; arguments: unknown }>();
  const paths = new Set<string>();
  const outputTexts: string[] = [];
  const workIds = new Set<string>();

  for (const entry of slice) {
    if (entry.kind === "im.batch" && isRecord(entry.data)) {
      if (string(entry.data.workId)) workIds.add(entry.data.workId);
      if (isRecord(entry.data.reportText) && string(entry.data.reportText.workId)) {
        workIds.add(entry.data.reportText.workId);
      }
      continue;
    }
    if (entry.kind === "pi.assistant") {
      const content = entry.model?.[0]?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (isRecord(block) && block.type === "toolCall" && string(block.id) && string(block.name)) {
            callsById.set(block.id, { name: block.name, arguments: block.arguments });
          }
        }
      }
      continue;
    }
    if (entry.kind !== "pi.tool-result") continue;
    const result = entry.model?.[0];
    if (!result || result.role !== "toolResult" || result.isError) continue;
    const callId = "toolCallId" in result && string(result.toolCallId) ? result.toolCallId : "";
    const call = callId ? callsById.get(callId) : undefined;
    const name = result.toolName;
    if ((name === "work_detail" || name === "work_log" || name === "work_review") && isRecord(call?.arguments) && string(call.arguments.workId)) {
      workIds.add(call.arguments.workId);
    }
    const extracted = extractProducedPathsFromToolCall({
      name,
      rawInput: call?.arguments,
      output: {
        content: result.content,
        details: result.details,
        data: entry.data,
      },
      isError: false,
    });
    for (const p of extracted.paths) {
      if (paths.size < MAX_COLLECTED_PATHS) paths.add(p);
    }
    outputTexts.push(...extracted.outputTexts);
  }
  return { producedPaths: [...paths], outputTexts, referencedWorkIds: [...workIds] };
}

const BOUNDARY_CHAR_RE = /[\s"'`<>()[\]{},;:=：，。！？（）【】「」『』；、]/;

function textMentionsExactPath(texts: readonly string[], needle: string): boolean {
  if (!needle || needle.length < 4 || !isAbsolute(needle)) return false;
  for (const text of texts) {
    let from = 0;
    while (from < text.length) {
      const idx = text.indexOf(needle, from);
      if (idx < 0) break;
      const before = idx === 0 || BOUNDARY_CHAR_RE.test(text[idx - 1]!);
      const afterPos = idx + needle.length;
      const after = afterPos === text.length || BOUNDARY_CHAR_RE.test(text[afterPos]!);
      if (before && after) return true;
      from = idx + needle.length;
    }
  }
  return false;
}

async function storeHostedImageBytes(dataDir: string, bytes: Buffer): Promise<string> {
  const folder = join(dataDir, "chat-images");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const id = createHash("sha256").update(bytes).digest("hex");
  const dest = join(folder, id);
  const temp = join(folder, `.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, bytes, { mode: 0o600, flag: "wx", flush: true });
    await rename(temp, dest);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    const existing = await readFile(dest).catch(() => undefined);
    if (existing && createHash("sha256").update(existing).digest("hex") === id) return id;
    throw error;
  }
  return id;
}

async function readVerifiedControlledImage(
  candidate: string,
  expectedRealPath: string,
  images: ImageProcessor,
): Promise<{ bytes: Buffer; mimeType: "image/png" | "image/jpeg" | "image/webp" } | undefined> {
  let file;
  try {
    file = await open(expectedRealPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size <= 0 || info.size > PREVIEW_LIMIT.image) return undefined;
    // Re-check resolved path and inode after open to prevent symlink swap between authorization and read.
    const current = await resolveLocalReadablePath(candidate).catch(() => undefined);
    if (current !== expectedRealPath) return undefined;
    const named = await stat(current).catch(() => undefined);
    if (!named || named.dev !== info.dev || named.ino !== info.ino) return undefined;

    const head = await readPrefix(file, 16);
    const mime = imageMime(head);
    if (!mime) return undefined;

    const raw = await readPrefix(file, info.size);
    if (raw.length !== info.size) return undefined;
    const dims = mime === "image/gif"
      ? (raw.length >= 10 ? { width: raw.readUInt16LE(6), height: raw.readUInt16LE(8) } : undefined)
      : imageHeader(raw);
    if (!dims || !dims.width || !dims.height || dims.width * dims.height > MAX_HOSTED_PIXELS) return undefined;
    if (mime === "image/webp" && raw.length >= 21 && raw.toString("ascii", 12, 16) === "VP8X" && ((raw[20] ?? 0) & 2)) {
      return undefined;
    }

    const prepared = await images.prepare(
      Uint8Array.from(raw),
      mime === "image/gif" ? "application/octet-stream" : mime,
      { maxWidth: 2048, maxHeight: 2048, maxBytes: PREVIEW_LIMIT.image },
    );
    if (!prepared || (prepared.mimeType !== "image/png" && prepared.mimeType !== "image/jpeg" && prepared.mimeType !== "image/webp")) {
      return undefined;
    }
    const bytes = Buffer.from(prepared.data, "base64");
    if (bytes.length === 0 || bytes.length > PREVIEW_LIMIT.image) return undefined;
    return { bytes, mimeType: prepared.mimeType };
  } catch {
    return undefined;
  } finally {
    await file.close().catch(() => {});
  }
}

export type SnapshotOutboundImagesParams = {
  dataDir: string;
  images: ImageProcessor;
  text: string;
  cwd: string;
  roots: readonly string[];
  allowRoots: boolean;
  guestTriggered: boolean;
  turnProducedPaths?: readonly string[];
  turnOutputTexts?: readonly string[];
};

/**
 * Scan outbound Bot Markdown image references and snapshot controlled images into
 * content-addressed `<dataDir>/chat-images/<sha256>` files.
 */
export async function snapshotOutboundMarkdownImages(
  params: SnapshotOutboundImagesParams,
): Promise<Record<string, HostedMessageImage> | undefined> {
  const targets = extractMarkdownImageTargets(params.text);
  if (targets.length === 0) return undefined;

  const allowedRoots = params.allowRoots
    ? (await Promise.all(params.roots.map((root) => canonical(resolve(root)).catch(() => undefined))))
      .filter((root): root is string => Boolean(root))
    : [];

  const producedRealPaths = new Set<string>();
  if (!params.guestTriggered && params.turnProducedPaths?.length) {
    const resolved = await Promise.all(
      params.turnProducedPaths.slice(0, MAX_COLLECTED_PATHS).map(async (rawPath) => {
        const normalized = normalizeToolPathInput(rawPath);
        if (!normalized || normalized.includes("\0")) return undefined;
        return resolveLocalReadablePath(resolve(params.cwd, normalized)).catch(() => undefined);
      }),
    );
    for (const p of resolved) {
      if (p) producedRealPaths.add(p);
    }
  }
  const outputTexts = !params.guestTriggered && params.turnOutputTexts?.length ? params.turnOutputTexts : [];

  const hosted: Record<string, HostedMessageImage> = {};
  for (const target of targets.slice(0, MAX_HOSTED_MESSAGE_IMAGES)) {
    const normalized = normalizeToolPathInput(target.path);
    if (!normalized || normalized.includes("\0")) continue;
    const candidate = resolve(params.cwd, normalized);
    const realPath = await resolveLocalReadablePath(candidate).catch(() => undefined);
    if (!realPath) continue;

    let source: HostedMessageImageSource | undefined;
    if (params.allowRoots && allowedRoots.some((root) => within(root, realPath))) {
      source = "roots";
    } else if (
      !params.guestTriggered &&
      (producedRealPaths.has(realPath) ||
        textMentionsExactPath(outputTexts, realPath) ||
        textMentionsExactPath(outputTexts, candidate))
    ) {
      source = "turn";
    }
    if (!source) continue;

    const verified = await readVerifiedControlledImage(candidate, realPath, params.images);
    if (!verified) continue;

    try {
      const id = await storeHostedImageBytes(params.dataDir, verified.bytes);
      hosted[target.key] = {
        id,
        name: basename(target.path).slice(0, 256) || "图片",
        mimeType: verified.mimeType,
        source,
      };
    } catch {
      // Never block outbound message persistence if a single snapshot write fails.
    }
  }
  return Object.keys(hosted).length > 0 ? hosted : undefined;
}
