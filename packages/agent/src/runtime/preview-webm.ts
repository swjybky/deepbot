import type { FileHandle } from "node:fs/promises";
import { readPrefix } from "./artifact-files.ts";

// EBML IDs keep the length marker. Element sizes drop it and cannot be unknown within the header.
function vint(bytes: Buffer, start: number, end: number, id = false) {
  const first = bytes[start] ?? 0;
  if (!first || start >= end) return;
  let length = 1, marker = 0x80;
  while (!(first & marker)) { ++length; marker >>= 1; }
  const next = start + length;
  if (next > end || (id && length > 4)) return;
  let value = id ? first : first & (marker - 1);
  for (let offset = start + 1; offset < next; offset++) value = value * 256 + bytes[offset]!;
  if (!Number.isSafeInteger(value) || (!id && value === 2 ** (7 * length) - 1)) return;
  return { value, next };
}

/** Match the EBML DocType, since WebM and other Matroska files have the same signature. */
export async function isPreviewWebm(file: FileHandle, head: Buffer) {
  if (head.length < 4 || head.readUInt32BE(0) !== 0x1a45dfa3) return false;
  const bytes = await readPrefix(file, 4096);
  const size = vint(bytes, 4, bytes.length);
  if (!size) return false;
  const end = size.next + size.value;
  if (end > bytes.length) return false;
  let docType: string | undefined;
  for (let offset = size.next; offset < end;) {
    const id = vint(bytes, offset, end, true);
    const length = id && vint(bytes, id.next, end);
    if (!id || !length || length.next + length.value > end) return false;
    offset = length.next + length.value;
    if (id.value === 0x4282) {
      if (docType !== undefined || length.value !== 4) return false;
      docType = bytes.toString("latin1", length.next, offset);
    }
  }
  return docType === "webm";
}
