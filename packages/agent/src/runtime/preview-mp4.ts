import type { FileHandle } from "node:fs/promises";

// Inspect the sample descriptions and data references without reading mdat (moov may be at EOF).
// No reference movies, fragmented movies, encrypted sample entries or external track URLs.
const invalid = () => new Error("不支持或损坏的 MP4，请使用可定位的 H.264 短片");
type Box = { type: string; start: number; end: number };
function box(b: Buffer, pos: number, end: number, offset = 0): Box {
  if (pos + 8 > b.length) throw invalid();
  let size = b.readUInt32BE(pos), header = 8;
  if (size === 1) { size = Number(b.readBigUInt64BE(pos + 8)); header = 16; }
  if (!size) size = end - pos - offset;
  if (!Number.isSafeInteger(size) || size < header || pos + offset + size > end) throw invalid();
  return { type: b.toString("latin1", pos + 4, pos + 8), start: pos + offset + header, end: pos + offset + size };
}
function children(b: Buffer, p: Box, skip = 0) {
  const list: Box[] = [];
  for (let off = p.start + skip; off < p.end;) {
    if (list.length >= 4096) throw invalid();
    const child = box(b, off, p.end); list.push(child); off = child.end;
  }
  return list;
}
function child(b: Buffer, p: Box, name: string) {
  const found = children(b, p).find(c => c.type === name);
  if (!found) throw invalid(); return found;
}
// ISO/IEC 14496 descriptors are length-prefixed (1–4 base-128 octets). mp4a alone is not a codec.
function descriptor(b: Buffer, pos: number, end: number, tag: number) {
  if (pos >= end || b[pos++] !== tag) throw invalid();
  let size = 0;
  for (let i = 0; i < 4 && pos < end; ++i) {
    const n = b[pos++]!; size = size * 128 + (n & 127);
    if (!(n & 128)) { if (pos + size > end) throw invalid(); return { start: pos, end: pos + size }; }
  }
  throw invalid();
}
function aacLC(b: Buffer, entry: Box) {
  if (entry.type !== "mp4a") return false;
  const esds = children(b, entry, 28).find(c => c.type === "esds"); if (!esds) return false;
  const es = descriptor(b, esds.start + 4, esds.end, 3);
  let p = es.start + 3;
  const flags = b[p - 1]!;
  if (flags & 128) p += 2;
  if (flags & 64) return false; // external URL
  if (flags & 32) p += 2;
  const config = descriptor(b, p, es.end, 4);
  if (b[config.start] !== 0x40 || (b[config.start + 1]! >> 2) !== 5) return false;
  const audio = descriptor(b, config.start + 13, config.end, 5);
  return audio.end - audio.start >= 2 && (b[audio.start]! >> 3) === 2;
}
export async function checkPreviewMp4(file: FileHandle, size: number) {
  let movie = false, data = false, n = 0;
  const header = Buffer.alloc(16);
  for (let off = 0; off < size;) {
    const { bytesRead } = await file.read(header, 0, 16, off);
    if (++n > 4096) throw invalid();
    const top = box(header.subarray(0, bytesRead), 0, size, off); off = top.end;
    if (top.type === "mdat") data = true;
    if (top.type === "moof") throw invalid();
    if (top.type !== "moov") continue;
    if (movie || top.end - top.start > 4 * 1024 * 1024) throw invalid();
    const b = Buffer.alloc(top.end - top.start);
    if ((await file.read(b, 0, b.length, top.start)).bytesRead !== b.length) throw invalid();
    const list = children(b, { start: 0, end: b.length, type: "" });
    if (list.some(c => c.type === "rmra" || c.type === "mvex")) throw invalid();
    for (const track of list.filter(c => c.type === "trak")) {
      const mdia = child(b, track, "mdia"), minf = child(b, mdia, "minf");
      const dref = child(b, child(b, minf, "dinf"), "dref");
      const refs = children(b, dref, 8);
      if (!refs.length || !refs.every(r => r.type === "url " && r.end - r.start === 4 && b.readUInt32BE(r.start) === 1)) throw invalid();
      const h = child(b, mdia, "hdlr"), handler = b.toString("latin1", h.start + 8, h.start + 12);
      const stsd = child(b, child(b, minf, "stbl"), "stsd"), entries = children(b, stsd, 8);
      if (!entries.length) throw invalid();
      if (handler === "vide") {
        if (!entries.every(e => (e.type === "avc1" || e.type === "avc3") && children(b, e, 78).some(c =>
          c.type === "avcC" && c.end - c.start >= 7 && [66, 77, 88, 100].includes(b[c.start + 1]!)))) throw invalid();
        movie = true;
      } else if (handler !== "soun" || !entries.every(e => aacLC(b, e))) throw invalid();
    }
  }
  if (!movie || !data) throw invalid();
}
