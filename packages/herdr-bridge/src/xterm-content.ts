import type { IBuffer, ILink, Terminal } from "@xterm/xterm";

// xterm floors glyphHeight * lineHeight in device pixels, then rounds the
// entire canvas in CSS pixels. Align both grids for 125%, 150% and 175%.
export function lineHeight(glyphHeight: number, dpr: number): number {
  if (!glyphHeight) return 1.25;
  const step = [1, 2, 3, 4].find(n => Math.abs(n * dpr - Math.round(n * dpr)) < 0.0001);
  const unit = step ? Math.round(step * dpr) : 1;
  const height = Math.max(Math.ceil(glyphHeight / unit), Math.round(1.25 * glyphHeight / unit)) * unit;
  return (height + 0.01) / glyphHeight;
}

export function terminalQuote(term: Pick<Terminal, "buffer" | "rows" | "getSelection">): string {
  const selection = term.getSelection();
  if (selection) return selection.split(/\r?\n/, 200).join("\n");
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < Math.min(term.rows, 200); i++) {
    const line = buffer.getLine(buffer.viewportY + i);
    if (!line) break;
    if (line.isWrapped && lines.length) lines[lines.length - 1] += line.translateToString(true);
    else lines.push(line.translateToString(true));
  }
  return lines.join("\n").trimEnd();
}

// V8 stack traces, compiler diagnostics and absolute Unix/Windows paths.
// Don't match URL ports or wall clocks. WebLinksAddon handles HTTP(S).
const location = /(?:^|[\s("'（\[<`])((?:[a-zA-Z]:)?[^\s"'()`<>:：]+):([1-9]\d{0,8})(?::\d+)?(?=$|[\s)"'）\]>`,:;])/gu;

export function fileLinks(buffer: IBuffer, cols: number, y: number, open: (path: string, line: number) => void): ILink[] {
  // Walk one wrapped logical line. Bound work on unbroken multi-MB output.
  const limit = Math.ceil(4096 / cols);
  let first = y;
  while (first > 1 && y - first < limit && buffer.getLine(first - 1)?.isWrapped) first--;
  let text = "";
  const positions: { x: number; y: number }[] = [];
  for (let row = first; row <= y + limit; row++) {
    const line = buffer.getLine(row - 1);
    if (!line || (row > first && !line.isWrapped)) break;
    for (let x = 0; x < cols; x++) {
      const cell = line.getCell(x);
      if (!cell?.getWidth()) continue;
      // A double-width glyph that did not fit leaves a null cell at the
      // right margin. A literal space, in contrast, is part of the text.
      if (x === cols - 1 && !cell.getChars() && buffer.getLine(row)?.isWrapped) continue;
      const chars = cell.getChars() || " ";
      // Regex indices count UTF-16 units. Link ranges count terminal cells.
      for (let i = 0; i < chars.length; i++) positions.push({ x: x + 1, y: row });
      text += chars;
    }
  }
  const links: ILink[] = [];
  for (const match of text.matchAll(location)) {
    const path = match[1]!;
    if (!/[./\\]/.test(path) || path.startsWith("//")) continue;
    const label = match[0].slice(match[0].indexOf(path));
    const end = match.index + match[0].length;
    const range = { start: positions[end - label.length]!, end: positions[end - 1]! };
    if (range.start.y <= y && y <= range.end.y) {
      links.push({ text: label, range, activate: () => open(path, Number(match[2])) });
    }
  }
  return links;
}
