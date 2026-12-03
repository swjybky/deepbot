import { TextView, type TextViewDocument } from "nsh/base";
import { normalizeImageBlocks } from "../../desktop/ui/components/markdown-image";

/** Normalizes consecutive image-only lines into block images while leaving non-image replies untouched. */
export function prepareMobileMarkdown(raw: string): { markdown: string | null; document: TextViewDocument | null } {
  if (!/!\[/.test(raw)) return { markdown: raw, document: null };
  const parsed = TextView.parse(raw);
  const images = normalizeImageBlocks(parsed.blocks);
  let footnotesChanged = false;
  const footnotes = parsed.footnotes?.map((note) => {
    const inner = normalizeImageBlocks(note.children);
    if (!inner.changed) return note;
    footnotesChanged = true;
    return { ...note, children: inner.blocks };
  });
  if (!images.changed && !footnotesChanged) {
    return { markdown: raw, document: null };
  }
  return {
    markdown: null,
    document: {
      blocks: images.blocks,
      ...(footnotes ? { footnotes } : {}),
    },
  };
}
