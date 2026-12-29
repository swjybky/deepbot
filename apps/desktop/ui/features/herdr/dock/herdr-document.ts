export type Delimiter = "," | "\t";

export interface Cell {
  start: number;
  end: number;
  value: string;
}

export function parseTable(text: string, separator: Delimiter) {
  const rows: Cell[][] = [];
  let row: Cell[] = [];
  let width = 0, count = 0, limited = false;
  let start = text.startsWith("\uFEFF") ? 1 : 0;
  let quoted = false;
  for (let i = start; i <= text.length; i++) {
    const char = text[i];
    if (char === '"' && i === start) quoted = true;
    else if (char === '"' && quoted) {
      if (text[i + 1] === '"') i++;
      else quoted = false;
    } else if (i === text.length || (!quoted && (char === separator || char === "\n" || char === "\r"))) {
      if (i === start && i === text.length && !row.length) break;
      // A 2 MB file made entirely of separators would create millions of JS and native objects.
      if (++count > 100_000 || row.length === 512 || rows.length === 20_000) {
        limited = true;
        break;
      }
      const raw = text.slice(start, i);
      const value = raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
        ? raw.slice(1, -1).replaceAll('""', '"') : raw;
      row.push({ start, end: i, value });
      if (char !== separator) {
        width = Math.max(width, row.length);
        rows.push(row);
        row = [];
        if (char === "\r" && text[i + 1] === "\n") i++;
      }
      start = i + 1;
    }
  }
  const columns = Array.from({ length: width }, (_, i) => ({
    key: String(i), title: rows[0]?.[i]?.value || String(i + 1), width: 124,
  }));
  return { limited, rows, columns, data: rows.slice(1).map(r => r.map(c => c.value)) };
}

// Splice just this field. Re-serializing all rows changes quoting and newline conventions.
export function replaceCell(original: string, cell: Cell, value: string, separator: Delimiter) {
  if (value === cell.value) return original;
  const quoted = original[cell.start] === '"' || value.includes(separator) || /["\r\n]/.test(value);
  const field = quoted ? '"' + value.replaceAll('"', '""') + '"' : value;
  return original.slice(0, cell.start) + field + original.slice(cell.end);
}

export function savedDocument(original: string, value: string) {
  const withBom = original.startsWith("\uFEFF") && !value.startsWith("\uFEFF") ? "\uFEFF" + value : value;
  return original.includes("\r\n") && !/(^|[^\r])\n/.test(original) ? withBom.replace(/\r?\n/g, "\r\n") : withBom;
}
