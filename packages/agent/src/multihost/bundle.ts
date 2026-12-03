import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Bot, Message } from "../protocol.ts";
import { chatImagePath, storedChatImageId } from "../runtime/chat-images.ts";
import type { SerializedConversationEntry } from "./types.ts";

export function sha256Buffer(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function sha256Json(value: unknown): string {
  return sha256Buffer(Buffer.from(JSON.stringify(value), "utf8"));
}

export function atomicWriteBytes(destPath: string, bytes: Buffer, mode = 0o600): void {
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  const tmp = `${destPath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, bytes, { mode, flush: true });
  renameSync(tmp, destPath);
}

/** Rewrite embedded workspace root prefixes while preserving relative subpaths. */
export function rewriteWorkspacePrefix(value: string, oldWorkspace: string, newWorkspace: string): string {
  if (!oldWorkspace || !newWorkspace || oldWorkspace === newWorkspace) return value;
  const oldResolved = resolve(oldWorkspace);
  const newResolved = resolve(newWorkspace);
  if (value === oldResolved) return newResolved;
  if (value.startsWith(`${oldResolved}${sep}`)) {
    return `${newResolved}${value.slice(oldResolved.length)}`;
  }
  return value;
}

export function rewriteStructuredPaths(
  input: unknown,
  oldWorkspace: string,
  newWorkspace: string,
): unknown {
  if (typeof input === "string") {
    if (input === oldWorkspace || input.startsWith(`${oldWorkspace}${sep}`)) {
      return rewriteWorkspacePrefix(input, oldWorkspace, newWorkspace);
    }
    return input.includes(oldWorkspace) ? input.split(oldWorkspace).join(newWorkspace) : input;
  }
  if (Array.isArray(input)) {
    return input.map((item) => rewriteStructuredPaths(item, oldWorkspace, newWorkspace));
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = rewriteStructuredPaths(v, oldWorkspace, newWorkspace);
    }
    return out;
  }
  return input;
}

export function messageStoredImageIds(message: Pick<Message, "images" | "hostedImages">): string[] {
  const ids: string[] = [];
  for (const img of message.images ?? []) {
    const parsed = storedChatImageId(img.id);
    if (parsed) ids.push(parsed);
  }
  for (const img of Object.values(message.hostedImages ?? {})) {
    const parsed = storedChatImageId(img.id);
    if (parsed) ids.push(parsed);
  }
  return ids;
}

export function collectBotImageIds(messages: Message[]): Set<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    for (const id of messageStoredImageIds(m)) ids.add(id);
  }
  return ids;
}

export function enumerateRegularFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const results: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        results.push(relative(rootDir, full));
      }
    }
  };
  walk(rootDir);
  results.sort();
  return results;
}

export function computeWorkspaceChecksums(workspaceDir: string): Record<string, { bytes: number; sha256: string }> {
  const out: Record<string, { bytes: number; sha256: string }> = {};
  for (const relPath of enumerateRegularFiles(workspaceDir)) {
    const buf = readFileSync(join(workspaceDir, relPath));
    out[relPath] = { bytes: buf.length, sha256: sha256Buffer(buf) };
  }
  return out;
}

export function computeImageChecksums(
  dataDir: string,
  imageIds: Iterable<string>,
): Record<string, { bytes: number; sha256: string }> {
  const out: Record<string, { bytes: number; sha256: string }> = {};
  for (const id of imageIds) {
    const path = chatImagePath(dataDir, id);
    if (!existsSync(path)) continue;
    const buf = readFileSync(path);
    out[id] = { bytes: buf.length, sha256: sha256Buffer(buf) };
  }
  return out;
}

/** Move zero-reference chat images belonging only to an evicted Bot into archive without deleting shared ones. */
export function archiveUnreferencedImages(params: {
  dataDir: string;
  evictedImageIds: Iterable<string>;
  survivingBots: Bot[];
  survivingMessages: Message[];
  archiveDir: string;
}): string[] {
  const referencedElsewhere = new Set<string>();
  const survivingThreadIds = new Set(params.survivingBots.map((b) => b.threadId));
  for (const m of params.survivingMessages) {
    if (!survivingThreadIds.has(m.threadId)) continue;
    for (const id of messageStoredImageIds(m)) referencedElsewhere.add(id);
  }
  const moved: string[] = [];
  mkdirSync(params.archiveDir, { recursive: true, mode: 0o700 });
  for (const id of params.evictedImageIds) {
    if (referencedElsewhere.has(id)) continue;
    const src = chatImagePath(params.dataDir, id);
    if (!existsSync(src)) continue;
    renameSync(src, join(params.archiveDir, id));
    moved.push(id);
  }
  return moved;
}

/**
 * Compute updated `projectedEntries` watermark when migrating conversation entries to a new
 * `ConversationId` whose 1-based entry IDs differ from source. Keeps exact message count alignment
 * while resetting entry ID watermark cleanly to the newly appended entry count on the target.
 */
export function remappedProjectedEntries(
  sourceEntries: SerializedConversationEntry[],
  appendedCount: number,
  sourceWatermark: number,
): number {
  if (appendedCount === 0) return 0;
  if (sourceWatermark <= 0) return 0;
  return sourceWatermark >= sourceEntries.length ? appendedCount : Math.min(appendedCount, sourceWatermark);
}
