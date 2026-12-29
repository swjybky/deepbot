// What an agent pane shows on its computer: terminal text with SGR colors,
// the cells each character takes, and the screen laid out again at the
// window's width. A port of the iOS client's ANSIText, TerminalCells and
// TerminalReflow, so both read a pane the same way.

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The text's characters (grapheme clusters, as Swift counts them). */
export function graphemes(s: string): string[] {
    const out: string[] = [];
    for (const seg of segmenter.segment(s)) out.push(seg.segment);
    return out;
}

const WIDE_RANGES: [number, number][] = [
    [0x1100, 0x115f],
    [0x2e80, 0x303e],
    [0x3041, 0x33ff],
    [0x3400, 0x4dbf],
    [0x4e00, 0x9fff],
    [0xa000, 0xa4cf],
    [0xac00, 0xd7a3],
    [0xf900, 0xfaff],
    [0xfe30, 0xfe4f],
    [0xff00, 0xff60],
    [0xffe0, 0xffe6],
    [0x20000, 0x3fffd],
];
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}/u;

/** 2 for East Asian wide characters and emoji, otherwise 1. */
export function cellWidth(ch: string): number {
    const first = ch.codePointAt(0) ?? 0;
    // eslint-disable-next-line no-control-regex
    if (/^[\x00-\x7f]*$/.test(ch)) return 1;
    if (ch.includes('️') || EMOJI_PRESENTATION.test(ch)) return 2;
    for (const [lo, hi] of WIDE_RANGES) if (first >= lo && first <= hi) return 2;
    return 1;
}

export const textWidth = (s: string) => graphemes(s).reduce((n, ch) => n + cellWidth(ch), 0);

// MARK: - ANSI

export interface AnsiStyle {
    fg: string | null;
    bg: string | null;
    bold: boolean;
    dim: boolean;
    italic: boolean;
    underline: boolean;
    inverse: boolean;
    /** The terminal's cursor is on this cell (see `withCursor`). */
    cursor?: boolean;
}

export interface AnsiSpan {
    text: string;
    style: AnsiStyle;
}

const PLAIN: AnsiStyle = { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false };

// Black and white follow the theme, so text stays readable in both.
export const THEME_TEXT = 'var(--foreground)';
export const THEME_SECONDARY = 'var(--muted-foreground)';
export const THEME_BACKGROUND = 'var(--background)';

const PALETTE = [
    [0.0, 0.0, 0.0],
    [0.8, 0.24, 0.24],
    [0.3, 0.69, 0.31],
    [0.8, 0.65, 0.2],
    [0.25, 0.47, 0.85],
    [0.69, 0.35, 0.78],
    [0.24, 0.66, 0.73],
    [0.8, 0.8, 0.8],
];
const BRIGHT = [
    [0.45, 0.45, 0.45],
    [0.95, 0.4, 0.4],
    [0.45, 0.85, 0.45],
    [0.95, 0.85, 0.4],
    [0.45, 0.65, 0.98],
    [0.85, 0.5, 0.92],
    [0.4, 0.85, 0.9],
    [1.0, 1.0, 1.0],
];

const rgb = (r: number, g: number, b: number) => `rgb(${Math.round(r * 255)} ${Math.round(g * 255)} ${Math.round(b * 255)})`;

function basic(n: number, bright: boolean): string {
    if (n === 7 && !bright) return THEME_TEXT;
    if (n === 0 && !bright) return THEME_SECONDARY;
    const [r, g, b] = (bright ? BRIGHT : PALETTE)[n];
    return rgb(r, g, b);
}

function indexed(n: number): string {
    if (n >= 0 && n < 8) return basic(n, false);
    if (n >= 8 && n < 16) return basic(n - 8, true);
    if (n >= 16 && n < 232) {
        const v = n - 16;
        const steps = [0, 95, 135, 175, 215, 255].map(x => x / 255);
        return rgb(steps[Math.floor(v / 36)], steps[Math.floor(v / 6) % 6], steps[v % 6]);
    }
    if (n >= 232 && n < 256) {
        const w = (8 + (n - 232) * 10) / 255;
        return rgb(w, w, w);
    }
    return THEME_TEXT;
}

function applySGR(params: string, s: AnsiStyle): AnsiStyle {
    const codes = params === '' ? [0] : params.split(';').map(x => parseInt(x, 10) || 0);
    let out = { ...s };
    for (let k = 0; k < codes.length; k++) {
        const c = codes[k];
        if (c === 0) out = { ...PLAIN };
        else if (c === 1) out.bold = true;
        else if (c === 2) out.dim = true;
        else if (c === 3) out.italic = true;
        else if (c === 4) out.underline = true;
        else if (c === 7) out.inverse = true;
        else if (c === 22) out.bold = out.dim = false;
        else if (c === 23) out.italic = false;
        else if (c === 24) out.underline = false;
        else if (c === 27) out.inverse = false;
        else if (c >= 30 && c <= 37) out.fg = basic(c - 30, false);
        else if (c >= 90 && c <= 97) out.fg = basic(c - 90, true);
        else if (c === 39) out.fg = null;
        else if (c >= 40 && c <= 47) out.bg = basic(c - 40, false);
        else if (c >= 100 && c <= 107) out.bg = basic(c - 100, true);
        else if (c === 49) out.bg = null;
        else if (c === 38 || c === 48) {
            let color: string | null = null;
            if (k + 2 < codes.length && codes[k + 1] === 5) {
                color = indexed(codes[k + 2]);
                k += 2;
            } else if (k + 4 < codes.length && codes[k + 1] === 2) {
                color = `rgb(${codes[k + 2]} ${codes[k + 3]} ${codes[k + 4]})`;
                k += 4;
            }
            if (c === 38) out.fg = color;
            else out.bg = color;
        }
    }
    return out;
}

/** Terminal output as styled runs; escapes other than SGR (cursor moves, OSC titles) are dropped. */
export function parseAnsi(input: string): AnsiSpan[] {
    const out: AnsiSpan[] = [];
    let style = PLAIN;
    let run = '';
    const flush = () => {
        if (run) out.push({ text: run, style });
        run = '';
    };
    let i = 0;
    while (i < input.length) {
        const c = input[i];
        if (c === '\x1b' && i + 1 < input.length) {
            const next = input[i + 1];
            if (next === '[') {
                let j = i + 2;
                while (j < input.length && !(input.charCodeAt(j) >= 0x40 && input.charCodeAt(j) <= 0x7e)) j++;
                if (j < input.length && input[j] === 'm') {
                    flush();
                    style = applySGR(input.slice(i + 2, j), style);
                }
                i = j + 1;
                continue;
            }
            if (next === ']') {
                let j = i + 2;
                while (j < input.length && input[j] !== '\x07' && !(input[j] === '\x1b' && input[j + 1] === '\\')) j++;
                const body = input.slice(i + 2, j);
                i = j < input.length && input[j] === '\x07' ? j + 1 : j + 2;
                if (body === CURSOR_MARK_BODY) {
                    // The cell after the mark is where the cursor is: a run of its own.
                    const cell = graphemes(input.slice(i, i + 16))[0];
                    if (cell && cell !== '\x1b' && cell !== '\n') {
                        flush();
                        out.push({ text: cell === CURSOR_BLANK ? ' ' : cell, style: { ...style, cursor: true } });
                        i += cell.length;
                    }
                }
                continue;
            }
            i += 2;
            continue;
        }
        if (c === CURSOR_BLANK) run += ' ';
        else if (c !== '\r') run += c;
        i++;
    }
    flush();
    return out;
}

// MARK: - Cursor

const CURSOR_MARK_BODY = 'alma-cursor';
/** Marks the next cell as the cursor's; a string sequence, so every reader here passes it through as an escape. */
const CURSOR_MARK = `\x1b]${CURSOR_MARK_BODY}\x07`;
/** A blank cell the cursor sits on: a noncharacter, so no reflow takes it for a space to trim or break at. */
const CURSOR_BLANK = '\ufdd0';

export interface TerminalCursor {
    /** From the top of the screen, from 0. */
    row: number;
    /** In cells, from 0. */
    col: number;
    visible: boolean;
}

/** A `{ row, col, visible }` a screen push or `pane.read` carries, or null. */
export function cursorFrom(v: unknown): TerminalCursor | null {
    const c = v as Partial<TerminalCursor> | null | undefined;
    if (!c || typeof c.row !== 'number' || typeof c.col !== 'number' || c.row < 0 || c.col < 0) return null;
    return { row: Math.floor(c.row), col: Math.floor(c.col), visible: c.visible !== false };
}

/**
 * `raw` (the screen, rows from its top) with the cell at `row`/`col` marked
 * as the cursor's, blank rows and cells added to reach it. Drawn by
 * `parseAnsi` as a span with `style.cursor`; `reflow` and `fittingRules`
 * carry the mark along with its cell.
 */
export function withCursor(raw: string, row: number, col: number): string {
    const lines = raw.split('\n');
    while (lines.length <= row) lines.push('');
    const line = lines[row];
    const it = graphemes(line);
    let used = 0;
    let k = 0;
    while (k < it.length) {
        const c = it[k];
        if (c === '\x1b') {
            // Past the escape, whatever it is.
            let j = k + 1;
            if (it[j] === '[') {
                j++;
                while (j < it.length && !(it[j].length === 1 && it[j].charCodeAt(0) >= 0x40 && it[j].charCodeAt(0) <= 0x7e)) j++;
                j++;
            } else if (it[j] === ']') {
                while (j < it.length && it[j] !== '\x07' && !(it[j] === '\x1b' && it[j + 1] === '\\')) j++;
                j += it[j] === '\x1b' ? 2 : 1;
            } else j++;
            k = Math.min(j, it.length);
            continue;
        }
        if (c === '\r') {
            k++;
            continue;
        }
        const w = cellWidth(c);
        // On the cell, or on the second half of a wide one.
        if (used + w > col) {
            const before = it.slice(0, k).join('');
            const after = it.slice(k + 1).join('');
            lines[row] = before + CURSOR_MARK + (c === ' ' ? CURSOR_BLANK : c) + after;
            return lines.join('\n');
        }
        used += w;
        k++;
    }
    // Past the end of what the row has: blanks up to it, in no color.
    const pad = ' '.repeat(Math.max(0, col - used));
    lines[row] = `${line}${line.includes('\x1b[') ? '\x1b[0m' : ''}${pad}${CURSOR_MARK}${CURSOR_BLANK}`;
    return lines.join('\n');
}

/** The text without any escape sequences. */
export const stripAnsi = (input: string) =>
    parseAnsi(input)
        .map(s => s.text)
        .join('');

/** The colors a run is drawn with, after inverse and dim. */
export function spanColors(s: AnsiStyle): { color: string | undefined; background: string | undefined; opacity: number | undefined } {
    let fg = s.fg;
    let bg = s.bg;
    if (s.inverse) [fg, bg] = [bg ?? THEME_BACKGROUND, fg ?? THEME_TEXT];
    if (fg) return { color: fg, background: bg ?? undefined, opacity: s.dim ? 0.6 : undefined };
    return { color: s.dim ? THEME_SECONDARY : undefined, background: bg ?? undefined, opacity: undefined };
}

/** Styled runs split into lines; a style carries across a newline as in a terminal. */
export function ansiLines(input: string): AnsiSpan[][] {
    const lines: AnsiSpan[][] = [[]];
    for (const span of parseAnsi(input)) {
        const parts = span.text.split('\n');
        parts.forEach((text, k) => {
            if (k > 0) lines.push([]);
            if (text) lines[lines.length - 1].push({ text, style: span.style });
        });
    }
    return lines;
}

const styleSig = (s: AnsiStyle) => `${s.fg ?? ''}|${s.bg ?? ''}|${+s.bold}${+s.dim}${+s.italic}${+s.underline}${+s.inverse}${s.cursor ? 'c' : ''}`;

/** A row's runs as one string: two rows with the same one draw the same. */
export const rowSignature = (spans: AnsiSpan[]) => spans.map(s => `${styleSig(s.style)}\u0001${s.text}`).join('\u0002');

/**
 * A React key per row, from what the row draws (and which copy of it, for
 * rows drawn alike, the blank ones above all). As a screen streams, most
 * rows stay as they were or move up a few: keyed by what they draw, they
 * keep their DOM nodes and only the rows that changed are drawn again.
 * Keyed by position, every row of a screen that scrolled by one line was
 * rewritten (and its selection lost) on every push.
 */
export function rowKeys(lines: AnsiSpan[][]): { key: string; sig: string }[] {
    const seen = new Map<string, number>();
    return lines.map(spans => {
        const sig = rowSignature(spans);
        const n = seen.get(sig) ?? 0;
        seen.set(sig, n + 1);
        return { key: `${n}\u0003${sig}`, sig };
    });
}

export function trimTrailingBlankLines(s: string): string {
    const lines = s.split('\n');
    while (lines.length && !lines[lines.length - 1].includes(CURSOR_MARK) && stripAnsi(lines[lines.length - 1]).trim() === '') lines.pop();
    return lines.join('\n');
}

/**
 * Shortens runs of rule characters (───) so no line is wider than `columns`.
 * A separator drawn across the pane would otherwise wrap onto a second line.
 */
export function fittingRules(s: string, columns: number): string {
    return s
        .split('\n')
        .map(line => {
            let excess = graphemes(stripAnsi(line)).length - columns;
            if (excess <= 0) return line;
            const runs = [...line.matchAll(/[─━═]{4,}/g)].reverse();
            let out = line;
            for (const m of runs) {
                if (excess <= 0) break;
                const len = m[0].length;
                const cut = Math.min(excess, len - 1);
                out = out.slice(0, m.index) + m[0][0].repeat(len - cut) + out.slice(m.index! + len);
                excess -= cut;
            }
            return out;
        })
        .join('\n');
}

// MARK: - Reflow

type Token = { esc: string } | { ch: string; w: number };
const isChar = (t: Token): t is { ch: string; w: number } => 'ch' in t;
const SPACE: Token = { ch: ' ', w: 1 };

/** A space drawn on a background, such as the empty part of a meter or a highlighted tab's padding: it shows, so it is never a place to break or a gap to close. */
const PAINTED = '\u00a0';
/** What a meter is drawn with. */
const BAR_CELLS = new Set('█▉▊▋▌▍▎▏░▒▓' + PAINTED);

const BOX_LEADING = new Set('│┃║╭╮╰╯├┤┌┐└┘─━═▐▌█' + PAINTED);
const BOX_TRAILING = new Set('│┃║╮╯┐┘┤─━═');

class Line {
    constructor(readonly tokens: Token[]) {}

    static parse(raw: string): Line {
        const it = graphemes(raw);
        if (it[it.length - 1] === '\r') it.pop();
        const tokens: Token[] = [];
        let i = 0;
        while (i < it.length) {
            const c = it[i];
            if (c === '\x1b') {
                let j = i + 1;
                if (j < it.length && it[j] === '[') {
                    j++;
                    while (j < it.length && !(it[j].length === 1 && it[j].charCodeAt(0) >= 0x40 && it[j].charCodeAt(0) <= 0x7e)) j++;
                    j++;
                } else if (j < it.length && it[j] === ']') {
                    while (j < it.length && it[j] !== '\x07' && !(it[j] === '\x1b' && it[j + 1] === '\\')) j++;
                    j += j < it.length && it[j] === '\x1b' ? 2 : 1;
                } else {
                    j++;
                }
                j = Math.min(j, it.length);
                tokens.push({ esc: it.slice(i, j).join('') });
                i = j;
                continue;
            }
            if (c !== '\r') tokens.push({ ch: c, w: cellWidth(c) });
            i++;
        }
        return new Line(tokens);
    }

    get chars() {
        return this.tokens.filter(isChar);
    }

    get text() {
        return this.tokens.map(t => (isChar(t) ? t.ch : t.esc)).join('');
    }

    /** Cells up to the last character that isn't a space. */
    get width() {
        const cs = this.chars;
        let last = cs.length - 1;
        while (last >= 0 && (cs[last].ch === ' ' || cs[last].ch === PAINTED)) last--;
        let n = 0;
        for (let k = 0; k <= last; k++) n += cs[k].w;
        return n;
    }

    get isBlank() {
        return this.chars.every(c => c.ch === ' ');
    }

    get indent() {
        let n = 0;
        for (const c of this.chars) {
            if (c.ch !== ' ') break;
            n++;
        }
        return n;
    }

    get isBoxy() {
        const cs = this.chars.map(c => c.ch).filter(c => c !== ' ');
        if (!cs.length) return false;
        return BOX_LEADING.has(cs[0]) || BOX_TRAILING.has(cs[cs.length - 1]);
    }

    /** Where the text starts after a list marker (`⏺ `, `- `, `1. `, `⎿  `), so wrapped lines line up under it. */
    get textStart() {
        const cs = this.chars.map(c => c.ch);
        const start = this.indent;
        let end = start;
        while (end < cs.length && cs[end] !== ' ') end++;
        const marker = cs.slice(start, end).join('');
        if (end >= cs.length || !marker || !/^(?:\d{1,3}[.)]|[^\p{L}\p{N}]{1,2})$/u.test(marker)) return start;
        let text = end;
        while (text < cs.length && cs[text] === ' ') text++;
        return text < cs.length ? text : start;
    }

    /** The cells the first word takes; a wide (CJK) character is a word by itself. */
    get firstWord(): { width: number; wide: boolean } {
        const cs = this.chars;
        let k = 0;
        while (k < cs.length && cs[k].ch === ' ') k++;
        if (k >= cs.length) return { width: 0, wide: false };
        if (cs[k].w === 2) return { width: 2, wide: true };
        let n = 0;
        while (k < cs.length && cs[k].ch !== ' ' && cs[k].w === 1) n += cs[k++].w;
        return { width: n, wide: false };
    }

    get endsWide() {
        const cs = this.chars;
        for (let k = cs.length - 1; k >= 0; k--) if (cs[k].ch !== ' ') return cs[k].w === 2;
        return false;
    }

    trimmingTrailingSpaces(): Line {
        const t = this.tokens.slice();
        const kept: Token[] = [];
        while (t.length) {
            const last = t[t.length - 1];
            if (isChar(last) && (last.ch === ' ' || last.ch === PAINTED)) t.pop();
            else if (!isChar(last)) kept.unshift(t.pop()!);
            else break;
        }
        return new Line([...t, ...kept]);
    }

    droppingIndent(n: number): Token[] {
        let left = n;
        return this.tokens.filter(tok => {
            if (left > 0 && isChar(tok) && tok.ch === ' ') {
                left--;
                return false;
            }
            return true;
        });
    }
}

/** `raw` as the pane drew it at `paneColumns`, laid out at `width`. */
export function reflow(raw: string, paneColumns: number, width: number): string {
    if (width < 8) return raw;
    const rows = paintingSpaces(raw).split('\n').map(Line.parse);
    // A TUI often wraps a little short of the pane's edge: the widest written line says where.
    const widths = rows.filter(r => !r.isBoxy).map(r => r.width);
    const written = widths.length ? Math.max(...widths) : paneColumns;
    const wrapAt = Math.max(1, Math.min(paneColumns, written >= Math.floor((paneColumns * 3) / 5) ? written : paneColumns));
    const slack = 3;

    const out: string[] = [];
    let i = 0;
    while (i < rows.length) {
        let line = rows[i];
        if (line.isBoxy) {
            out.push(...wrap(fitBox(line, width), 0, width));
            i++;
            continue;
        }
        let hang = line.textStart;
        let row = line;
        while (i + 1 < rows.length) {
            const next = rows[i + 1];
            if (next.isBlank || next.isBoxy) break;
            const rowWidth = row.width;
            // The terminal's own wrap: the row filled the pane, and the rest went on the next row from its first column.
            const soft = rowWidth >= paneColumns && next.indent === 0;
            if (soft) {
                hang = 0;
            } else {
                // A TUI's wrap: what follows lines up under the text, is no new list item, and its first word didn't fit.
                if (next.indent !== hang || next.textStart !== next.indent) break;
                const word = next.firstWord;
                const need = (word.wide || row.endsWide ? 0 : 1) + word.width;
                if (!(rowWidth + need > wrapAt - slack)) break;
            }
            const tokens = soft ? line.tokens.slice() : line.trimmingTrailingSpaces().tokens.slice();
            if (!soft && !(next.firstWord.wide || row.endsWide)) tokens.push(SPACE);
            tokens.push(...next.droppingIndent(soft ? 0 : hang));
            line = new Line(tokens);
            row = next;
            i++;
        }
        out.push(...wrap(line.trimmingTrailingSpaces(), Math.min(hang, Math.floor(width / 3)), width));
        i++;
    }
    return out.join('\n');
}

/** `raw` with each space drawn on a background (or in reverse video) made `PAINTED`, the style carried from line to line. */
export function paintingSpaces(raw: string): string {
    if (!raw.includes('\x1b[')) return raw;
    let bg = false;
    let reverse = false;
    const apply = (params: string) => {
        const ps = params.split(';');
        for (let k = 0; k < ps.length; k++) {
            // `48:5:102` carries its color in one parameter, `48;5;102` in the next ones.
            const colon = ps[k].includes(':');
            const code = Number(ps[k].split(':')[0]) || 0;
            const skip = !colon && k + 1 < ps.length ? (ps[k + 1] === '5' ? 2 : 4) : 0;
            if (code === 0) bg = reverse = false;
            else if (code === 7) reverse = true;
            else if (code === 27) reverse = false;
            else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) bg = true;
            else if (code === 49) bg = false;
            else if (code === 48) {
                bg = true;
                k += skip;
            } else if (code === 38 || code === 58) k += skip;
        }
    };
    // eslint-disable-next-line no-control-regex
    return raw.replace(/\x1b\[([0-9;:?]*)([\x40-\x7e])| /g, (m, params: string | undefined, final: string | undefined) => {
        if (final === undefined) return bg || reverse ? PAINTED : m;
        if (final === 'm') apply(params ?? '');
        return m;
    });
}

/** A meter wider than `width`: shrunk to fit, keeping evenly spaced cells so it stays as full as it was. */
function shrinkingBars(line: Line, width: number): Line {
    let excess = line.width - width;
    if (excess <= 0) return line;
    const runs: number[][] = [];
    let run: number[] = [];
    line.tokens.forEach((tok, k) => {
        if (!isChar(tok)) return;
        if (BAR_CELLS.has(tok.ch)) run.push(k);
        else {
            if (run.length >= 10) runs.push(run);
            run = [];
        }
    });
    if (run.length >= 10) runs.push(run);
    const drop = new Set<number>();
    for (const r of runs.sort((a, b) => b.length - a.length)) {
        if (excess <= 0) break;
        const keep = Math.max(8, r.length - excess);
        if (keep >= r.length) continue;
        const kept = new Set(Array.from({ length: keep }, (_, i) => r[Math.floor((i * r.length) / keep)]));
        r.forEach(k => !kept.has(k) && drop.add(k));
        excess -= r.length - keep;
    }
    return drop.size ? new Line(line.tokens.filter((_, k) => !drop.has(k))) : line;
}

/** A boxed line made to fit: rules shortened and the padding before the right edge taken in. */
function fitBox(line: Line, width: number): Line {
    const fitted = Line.parse(fittingRules(line.text, width)).trimmingTrailingSpaces();
    let excess = fitted.width - width;
    let edge = -1;
    for (let k = fitted.tokens.length - 1; k >= 0; k--) {
        const t = fitted.tokens[k];
        if (isChar(t) && BOX_TRAILING.has(t.ch)) {
            edge = k;
            break;
        }
    }
    if (excess <= 0 || edge < 0) return fitted;
    const gap: number[] = [];
    for (let k = edge - 1; k >= 0; k--) {
        const t = fitted.tokens[k];
        if (isChar(t)) {
            if (t.ch === ' ') gap.push(k);
            else break;
        }
    }
    const tokens = fitted.tokens.slice();
    // Collected right to left, so removing in order never shifts one still to remove.
    for (const idx of gap.slice(0, -1).slice(0, excess)) {
        tokens.splice(idx, 1);
        excess--;
    }
    return new Line(tokens);
}

/** A line too wide with wide gaps in it: the widest gaps close to two spaces, as far as it takes to fit. */
function closingGaps(line: Line, width: number): Line {
    let excess = line.width - width;
    if (excess <= 0) return line;
    let lead = line.tokens.findIndex(t => isChar(t) && t.ch !== ' ');
    if (lead < 0) lead = 0;
    const gaps: number[][] = [];
    let run: number[] = [];
    line.tokens.forEach((tok, k) => {
        if (k < lead || !isChar(tok)) return;
        if (tok.ch === ' ') run.push(k);
        else {
            if (run.length >= 4) gaps.push(run);
            run = [];
        }
    });
    if (!gaps.length) return line;
    const drop = new Set<number>();
    for (const gap of gaps.slice().sort((a, b) => b.length - a.length)) {
        if (excess <= 0) break;
        const cut = Math.min(excess, gap.length - 2);
        gap.slice(0, cut).forEach(k => drop.add(k));
        excess -= cut;
    }
    return new Line(line.tokens.filter((_, k) => !drop.has(k)));
}

/** One logical line broken into rows of at most `width` cells, each continuation indented by `hang`. */
function wrap(input: Line, hang: number, width: number): string[] {
    const line = closingGaps(shrinkingBars(input, width), width);
    if (line.width <= width) return [line.text];
    const rows: string[] = [];
    let current: Token[] = [];
    let used = 0;
    let breakAt: { index: number; space: boolean } | null = null;
    const pad: Token[] = Array.from({ length: hang }, () => SPACE);

    const emit = (index: number, dropSpace: boolean) => {
        rows.push(new Line(current.slice(0, dropSpace ? index - 1 : index)).trimmingTrailingSpaces().text);
        // Escapes on the row just written still apply to the next one, as the parser carries style across lines.
        let rest = current.slice(index);
        let k = 0;
        while (k < rest.length && isChar(rest[k]) && (rest[k] as { ch: string }).ch === ' ') k++;
        rest = rest.slice(k);
        current = [...pad, ...rest];
        used = current.filter(isChar).reduce((n, c) => n + c.w, 0);
        breakAt = null;
    };

    for (const tok of line.tokens) {
        if (!isChar(tok)) {
            current.push(tok);
            continue;
        }
        const { ch: c, w } = tok;
        if (used + w > width && used > hang) {
            if (c === ' ') {
                emit(current.length, false);
                continue;
            }
            // Break at the last space unless that leaves the row mostly empty; a longer word is cut where it is.
            const b = breakAt as { index: number; space: boolean } | null;
            if (b && b.index > hang && new Line(current.slice(0, b.index)).width * 2 >= width) emit(b.index, b.space);
            else emit(current.length, false);
        }
        if (w === 2 && used > hang) breakAt = { index: current.length, space: false };
        current.push(tok);
        used += w;
        if (c === ' ') breakAt = { index: current.length, space: true };
        else if (w === 2) breakAt = { index: current.length, space: false };
    }
    const tail = new Line(current).trimmingTrailingSpaces();
    if (!tail.isBlank || rows.length === 0) rows.push(tail.text);
    return rows;
}

/**
 * The color a full-screen app paints its whole screen with, if it does. A
 * read of the screen drops each row's trailing blank cells and the blank rows,
 * so a screen painted black would show the view's own background around its
 * text. When most rows start on the same painted color, that is the screen's.
 */
export function screenBackground(lines: AnsiSpan[][]): { background: string; color: string | undefined } | undefined {
    const counts = new Map<string, number>();
    let rows = 0;
    for (const spans of lines) {
        if (!spans.length) continue;
        rows++;
        const bg = spanColors(spans[0].style).background;
        if (bg) counts.set(bg, (counts.get(bg) ?? 0) + 1);
    }
    if (rows < 3) return undefined;
    let best: string | undefined;
    let n = 0;
    for (const [bg, c] of counts) if (c > n) [best, n] = [bg, c];
    if (!best || n < rows * 0.6) return undefined;
    // Text left in the default color stays readable on the painted screen.
    const m = /^rgb\((\d+) (\d+) (\d+)\)$/.exec(best);
    const color = m ? (0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3] < 128 ? 'rgb(230 230 230)' : 'rgb(26 26 26)') : undefined;
    return { background: best, color };
}
