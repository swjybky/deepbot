/**
 * herdr-core reads a terminal as plain text only. Its colors come with an
 * attach: the first thing a viewer gets is the screen redrawn (modes, then
 * each row with its SGR colors, then the cursor), with `history` lines of
 * scrollback above it. This plays those bytes onto a grid and writes the
 * grid out the way the old herdr's `pane.read` does with `format: "ansi"`:
 * rows joined by `\n`, colors as SGR, every other sequence gone. The
 * phone's and the desktop's screen views read that and nothing else (a
 * charset switch passed through raw shows up as a stray letter).
 */

interface Cell {
    ch: string;
    /** The SGR parameters in effect, `''` for none. */
    sgr: string;
}

const BLANK: Cell = { ch: ' ', sgr: '' };

/** Cells a character takes: 0 for marks that join the one before, 2 for wide ones. */
export function cellWidth(cp: number): number {
    // Joiners, variation selectors and skin tones change the character before.
    if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x1f3fb && cp <= 0x1f3ff) || (cp >= 0xe0100 && cp <= 0xe01ef)) return 0;
    if (cp < 0x300) return 1;
    if (/\p{M}/u.test(String.fromCodePoint(cp))) return 0;
    if (
        (cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0x303e) ||
        (cp >= 0x3041 && cp <= 0x33ff) ||
        (cp >= 0x3400 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0x9fff) ||
        (cp >= 0xa000 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe4f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1f64f) ||
        (cp >= 0x1f900 && cp <= 0x1f9ff) ||
        (cp >= 0x20000 && cp <= 0x3fffd)
    )
        return 2;
    return /\p{Emoji_Presentation}/u.test(String.fromCodePoint(cp)) ? 2 : 1;
}

/** SGR parameters after `params` is applied to `current`: a reset (0 or empty) starts over. */
function nextSgr(current: string, params: string): string {
    let out = current;
    // Everything after the last reset is what is in effect.
    const codes = params.split(';');
    let last = -1;
    codes.forEach((c, i) => {
        // 38/48;5;0 and 38/48;2;0;… carry 0 as a value, not a reset.
        if ((c === '' || c === '0') && !isColorValue(codes, i)) last = i;
    });
    if (last >= 0) out = '';
    const rest = codes.slice(last + 1).filter(c => c !== '');
    if (rest.length) out = out ? `${out};${rest.join(';')}` : rest.join(';');
    return out;
}

/** Whether codes[i] is part of an extended color (38;5;n or 38;2;r;g;b). */
function isColorValue(codes: string[], i: number): boolean {
    for (let k = i - 1; k >= 0 && k >= i - 4; k--) {
        if (codes[k] !== '38' && codes[k] !== '48' && codes[k] !== '58') continue;
        const mode = codes[k + 1];
        if (mode === '5') return i === k + 2;
        if (mode === '2') return i >= k + 2 && i <= k + 4;
    }
    return false;
}

/**
 * The mouse reports the program asked for (DECSET 9/1000/1002/1003, encoded
 * per 1006): `press` reports clicks, `drag` motion with a button held too,
 * `any` all motion.
 */
export interface RepaintMouse {
    tracking: 'press' | 'drag' | 'any';
    sgr: boolean;
}

/** Where the cursor is left, rows from the top of what is returned. */
export interface RepaintCursor {
    row: number;
    col: number;
    visible: boolean;
}

/**
 * The grid `data` leaves on a screen `cols` wide, as SGR text. Rows grow
 * as the bytes need them, so history above the screen stays; `rows`, when
 * given, keeps only the last that many.
 */
export function renderRepaint(data: string, cols: number, rows?: number, height?: number): string {
    return renderRepaintScreen(data, cols, rows, height).text;
}

/**
 * `renderRepaint`, and where the bytes leave the cursor (null when that row was cut off).
 *
 * `height`: the terminal's rows, for a redraw with history. herdr-core
 * writes the history, scrolls it off with newlines, then homes the cursor
 * and clears the screen (`CSI H`, `CSI 2J`) and draws it: positions count
 * from the screen's top and the clear spares what scrolled above it, as in
 * a terminal. Without it the clear took the history too, so a read of the
 * lines above the screen (0.1.22 has no colored read of its own) came back
 * with the screen alone and the phone fell back to plain text: scrolled up,
 * the terminal went grey and its rows jumped (Discord: tangcuyu).
 */
export function renderRepaintScreen(
    data: string,
    cols: number,
    rows?: number,
    height?: number
): { text: string; cursor: RepaintCursor | null; mouse: RepaintMouse | null; alt: boolean } {
    const width = Math.max(1, cols);
    const tall = height && height > 0 ? Math.floor(height) : 0;
    // The grid row the screen's first row is (rows above it: history).
    let screenTop = 0;
    let tracking: RepaintMouse['tracking'] | null = null;
    let sgrMouse = false;
    // A repaint opens with a soft reset (`CSI ! p`), which shows the cursor; `CSI ? 25 l` hides it.
    let visible = true;
    let saved: { r: number; c: number } | null = null;
    let grid: Cell[][] = [[]];
    // The main screen while a full-screen app has the alternate one. A
    // redraw paints the main screen first (a shell's old prompts, say),
    // then `CSI ? 1049 h` and the app's screen: drawn onto one grid, the
    // app's rows came out with the prompts showing through past their ends.
    let main: { grid: Cell[][]; r: number; c: number; screenTop: number } | null = null;
    let r = 0;
    let c = 0;
    let sgr = '';
    // A character in the last column leaves the cursor there until the next one wraps.
    let lastChar = '';
    let lastWidth = 1;
    let pendingWrap = false;
    const row = (n: number) => {
        while (grid.length <= n) grid.push([]);
        return grid[n];
    };
    // Down n rows; past the screen's bottom the top row scrolls into history.
    const down = (n: number) => {
        r += n;
        if (tall && r - screenTop >= tall) screenTop = r - tall + 1;
    };
    const put = (ch: string, w: number) => {
        if (w === 0) {
            // Joins the character before it.
            const line = row(r);
            const at = Math.max(0, c - 1);
            let k = at;
            while (k > 0 && line[k]?.ch === '') k--;
            if (line[k]) {
                line[k] = { ...line[k], ch: line[k].ch + ch };
                if (lastChar) lastChar += ch;
            }
            return;
        }
        if (pendingWrap || c + w > width) {
            down(1);
            c = 0;
            pendingWrap = false;
        }
        const line = row(r);
        while (line.length < c) line.push(BLANK);
        line[c] = { ch, sgr };
        if (w === 2) line[c + 1] = { ch: '', sgr };
        lastChar = ch;
        lastWidth = w;
        c += w;
        if (c >= width) {
            c = width - 1;
            pendingWrap = true;
        }
    };
    const erase = (line: Cell[], from: number, to: number) => {
        for (let k = from; k < Math.min(to, line.length); k++) line[k] = sgr ? { ch: ' ', sgr } : BLANK;
        if (to >= line.length && !sgr) line.length = Math.min(line.length, from);
    };

    let i = 0;
    while (i < data.length) {
        const ch = data[i];
        const code = ch.charCodeAt(0);
        if (ch === '\x1b') {
            const next = data[i + 1];
            if (next === '[') {
                let j = i + 2;
                while (j < data.length && (data.charCodeAt(j) < 0x40 || data.charCodeAt(j) > 0x7e)) j++;
                const body = data.slice(i + 2, j);
                const final = data[j];
                i = j + 1;
                if (body === '!' && final === 'p') {
                    visible = true;
                    continue;
                }
                if (body.startsWith('?') && (final === 'h' || final === 'l')) {
                    const on = final === 'h';
                    for (const mode of body.slice(1).split(';')) {
                        if (mode === '25') visible = on;
                        else if (mode === '1006') sgrMouse = on;
                        else if (mode === '1049' || mode === '1047' || mode === '47') {
                            if (on && !main) {
                                // A blank screen of its own, with no history above it.
                                main = { grid, r, c, screenTop };
                                grid = [[]];
                                // The cursor keeps its place on the screen.
                                r -= screenTop;
                                screenTop = 0;
                            } else if (!on && main) {
                                grid = main.grid;
                                screenTop = main.screenTop;
                                if (mode === '1049') ({ r, c } = main);
                                else r += screenTop;
                                main = null;
                            }
                            pendingWrap = false;
                        }
                        else {
                            const kind = MOUSE_MODES[mode];
                            if (kind) tracking = on ? kind : tracking === kind ? null : tracking;
                        }
                    }
                    continue;
                }
                if (body === '' && (final === 's' || final === 'u')) {
                    if (final === 's') saved = { r, c };
                    else if (saved) {
                        ({ r, c } = saved);
                        pendingWrap = false;
                    }
                    continue;
                }
                if (/^[<=>?!]/.test(body) || /[ -/]/.test(body)) continue;
                const nums = body.split(';').map(n => Number.parseInt(n, 10));
                const n1 = Number.isFinite(nums[0]) && nums[0] > 0 ? nums[0] : 1;
                switch (final) {
                    case 'm':
                        sgr = nextSgr(sgr, body);
                        break;
                    case 'H':
                    case 'f':
                        r = screenTop + n1 - 1;
                        c = Math.min(width - 1, (Number.isFinite(nums[1]) && nums[1] > 0 ? nums[1] : 1) - 1);
                        pendingWrap = false;
                        break;
                    case 'G':
                    case '`':
                        c = Math.min(width - 1, n1 - 1);
                        pendingWrap = false;
                        break;
                    case 'd':
                        r = screenTop + n1 - 1;
                        pendingWrap = false;
                        break;
                    case 'A':
                        r = Math.max(screenTop, r - n1);
                        pendingWrap = false;
                        break;
                    case 'B':
                    case 'e':
                        r = tall ? Math.min(screenTop + tall - 1, r + n1) : r + n1;
                        pendingWrap = false;
                        break;
                    case 'C':
                    case 'a':
                        c = Math.min(width - 1, c + n1);
                        pendingWrap = false;
                        break;
                    case 'D':
                        c = Math.max(0, c - n1);
                        pendingWrap = false;
                        break;
                    case 'b':
                        if (lastChar) {
                            const count = Math.min(n1, width * Math.max(1, tall || 100));
                            for (let k = 0; k < count; k++) put(lastChar, lastWidth);
                        }
                        break;
                    case 'E':
                        r = tall ? Math.min(screenTop + tall - 1, r + n1) : r + n1;
                        c = 0;
                        pendingWrap = false;
                        break;
                    case 'F':
                        r = Math.max(screenTop, r - n1);
                        c = 0;
                        pendingWrap = false;
                        break;
                    case 'K': {
                        const line = row(r);
                        const mode = Number.isFinite(nums[0]) ? nums[0] : 0;
                        if (mode === 0) erase(line, c, Infinity);
                        else if (mode === 1) erase(line, 0, c + 1);
                        else erase(line, 0, Infinity);
                        break;
                    }
                    case 'X':
                        erase(row(r), c, c + n1);
                        break;
                    case 'J': {
                        const mode = Number.isFinite(nums[0]) ? nums[0] : 0;
                        if (mode === 2 || mode === 3) {
                            // The screen, not the history above it: the redraw clears first.
                            grid.length = Math.min(grid.length, screenTop);
                            row(screenTop);
                        } else if (mode === 0) {
                            erase(row(r), c, Infinity);
                            grid.length = Math.min(grid.length, r + 1);
                        } else {
                            for (let k = screenTop; k < r; k++) grid[k] = [];
                            erase(row(r), 0, c + 1);
                        }
                        break;
                    }
                }
                continue;
            }
            if (next === ']' || next === 'P' || next === '_' || next === '^' || next === 'X') {
                // A string sequence, to BEL or ST.
                let j = i + 2;
                while (j < data.length && data[j] !== '\x07' && !(data[j] === '\x1b' && data[j + 1] === '\\')) j++;
                i = data[j] === '\x07' ? j + 1 : j + 2;
                continue;
            }
            if (next === '7') saved = { r, c };
            else if (next === '8' && saved) {
                ({ r, c } = saved);
                pendingWrap = false;
            }
            // A charset choice takes one more character; anything else is two.
            i += next === '(' || next === ')' || next === '*' || next === '+' || next === '#' || next === '%' ? 3 : 2;
            continue;
        }
        if (code < 0x20 || code === 0x7f) {
            if (ch === '\r') {
                c = 0;
                pendingWrap = false;
            } else if (ch === '\n') {
                down(1);
                pendingWrap = false;
                row(r);
            } else if (ch === '\t') {
                c = Math.min(width - 1, (Math.floor(c / 8) + 1) * 8);
            } else if (ch === '\b') {
                c = Math.max(0, c - 1);
                pendingWrap = false;
            }
            i += 1;
            continue;
        }
        const cp = data.codePointAt(i)!;
        const s = String.fromCodePoint(cp);
        put(s, cellWidth(cp));
        i += s.length;
    }

    let lines = grid.map(line => {
        let out = '';
        let cur = '';
        // Plain blanks at the end of a row are not part of it.
        let end = line.length;
        while (end > 0 && (line[end - 1]?.ch === ' ' || line[end - 1] === undefined) && !(line[end - 1]?.sgr ?? '')) end--;
        for (let k = 0; k < end; k++) {
            const cell = line[k] ?? BLANK;
            if (cell.ch === '') continue;
            if (cell.sgr !== cur) {
                out += cell.sgr ? `\x1b[0;${cell.sgr}m` : '\x1b[0m';
                cur = cell.sgr;
            }
            out += cell.ch;
        }
        return cur ? out + '\x1b[0m' : out;
    });
    let top = 0;
    if (rows && lines.length > rows) {
        top = lines.length - rows;
        lines = lines.slice(top);
    }
    const cursorRow = r - top;
    const cursor = cursorRow >= 0 && (!rows || cursorRow < rows) ? { row: cursorRow, col: Math.min(c, width - 1), visible } : null;
    // `alt`: a full-screen app has the alternate screen, which keeps no history above it.
    return { text: lines.join('\n'), cursor, mouse: tracking ? { tracking, sgr: sgrMouse } : null, alt: main !== null };
}

const MOUSE_MODES: Record<string, RepaintMouse['tracking']> = { '9': 'press', '1000': 'press', '1002': 'drag', '1003': 'any' };
