/**
 * Codex's code mode (0.172+): the model runs its tools from a JavaScript
 * cell, a `custom_tool_call` named `exec`, such as
 *
 *     const w = "/repo";
 *     await Promise.allSettled([tools.exec_command({cmd: "git status", workdir: w}), …]);
 *
 * and each command it starts comes back later as an `item_completed`
 * CommandExecution event. The cell is read here for the commands it asks
 * for, so each shows while it runs, and for the ones that asked to leave
 * the sandbox, so the approval can be shown. It is not a JavaScript parser:
 * only string literals, templates over constants and object literals are
 * understood, and a command built any other way is left unknown (`''`).
 */

export interface CodexCellCommand {
    /** The command as Codex will run it, or '' when the cell builds it in a way not read here. */
    command: string;
    /** Why it asks to run outside the sandbox, when it does. */
    justification?: string;
}

export interface CodexCell {
    commands: CodexCellCommand[];
    /** Every tool the cell calls, in order (`exec_command`, `write_stdin`, `image_gen__imagegen`, …). */
    tools: string[];
    /** Whether the cell only polls running commands (`write_stdin` with nothing to type). */
    polls: boolean;
}

/** A string literal, template or identifier read from the cell: its value, or null when it can't be known. */
interface Value {
    value: string | null;
    end: number;
}

const IDENT = /[A-Za-z_$][\w$]*/y;
/** Whitespace as read here: ASCII only, so the Go port reads it the same. */
const SPACE = /[ \t\n\r\v\f]/;

function decodeEscape(s: string, i: number): { text: string; end: number } {
    const c = s[i];
    switch (c) {
        case 'n':
            return { text: '\n', end: i + 1 };
        case 't':
            return { text: '\t', end: i + 1 };
        case 'r':
            return { text: '\r', end: i + 1 };
        case 'b':
            return { text: '\b', end: i + 1 };
        case 'f':
            return { text: '\f', end: i + 1 };
        case 'v':
            return { text: '\v', end: i + 1 };
        case '0':
            return { text: '\0', end: i + 1 };
        case '\n':
            return { text: '', end: i + 1 };
        case 'x': {
            const h = s.slice(i + 1, i + 3);
            return /^[0-9a-fA-F]{2}$/.test(h) ? { text: String.fromCharCode(parseInt(h, 16)), end: i + 3 } : { text: 'x', end: i + 1 };
        }
        case 'u': {
            if (s[i + 1] === '{') {
                const close = s.indexOf('}', i + 2);
                const h = close > 0 ? s.slice(i + 2, close) : '';
                if (/^[0-9a-fA-F]{1,6}$/.test(h) && parseInt(h, 16) <= 0x10ffff) return { text: String.fromCodePoint(parseInt(h, 16)), end: close + 1 };
                return { text: 'u', end: i + 1 };
            }
            const h = s.slice(i + 1, i + 5);
            return /^[0-9a-fA-F]{4}$/.test(h) ? { text: String.fromCharCode(parseInt(h, 16)), end: i + 5 } : { text: 'u', end: i + 1 };
        }
        default:
            return { text: c ?? '', end: i + 1 };
    }
}

/** The quoted string starting at `i` (`"…"` or `'…'`). */
function readQuoted(s: string, i: number): Value {
    const q = s[i];
    let out = '';
    let j = i + 1;
    while (j < s.length) {
        const c = s[j];
        if (c === q) return { value: out, end: j + 1 };
        if (c === '\\') {
            const e = decodeEscape(s, j + 1);
            out += e.text;
            j = e.end;
            continue;
        }
        out += c;
        j++;
    }
    return { value: null, end: s.length };
}

/** Where the `${…}` expression starting at `i` (just after `${`) ends: the index of its `}`. */
function exprEnd(s: string, i: number): number {
    let depth = 0;
    let j = i;
    while (j < s.length) {
        const c = s[j];
        if (c === '"' || c === "'") {
            j = readQuoted(s, j).end;
            continue;
        }
        if (c === '`') {
            j = readTemplate(s, j, false, new Map()).end;
            continue;
        }
        if (c === '{') depth++;
        else if (c === '}') {
            if (depth === 0) return j;
            depth--;
        }
        j++;
    }
    return s.length;
}

/** The template starting at `i` (at its backtick); `${name}` takes a known constant's value. */
function readTemplate(s: string, i: number, raw: boolean, consts: Map<string, string | null>): Value {
    let out: string | null = '';
    let j = i + 1;
    while (j < s.length) {
        const c = s[j];
        if (c === '`') return { value: out, end: j + 1 };
        if (c === '\\') {
            if (raw) {
                if (out !== null) out += s.slice(j, j + 2);
                j += 2;
                continue;
            }
            const e = decodeEscape(s, j + 1);
            if (out !== null) out += e.text;
            j = e.end;
            continue;
        }
        if (c === '$' && s[j + 1] === '{') {
            const end = exprEnd(s, j + 2);
            const name = s.slice(j + 2, end).replace(/^[ \t\n\r\v\f]+|[ \t\n\r\v\f]+$/g, '');
            const v = /^[A-Za-z_$][\w$]*$/.test(name) ? consts.get(name) : undefined;
            out = out !== null && typeof v === 'string' ? out + v : null;
            j = end + 1;
            continue;
        }
        if (out !== null) out += c;
        j++;
    }
    return { value: null, end: s.length };
}

function skipSpace(s: string, i: number): number {
    while (i < s.length && SPACE.test(s[i])) i++;
    return i;
}

/** A value at `i`: a string literal, a template (String.raw too), or a constant by name. */
function readValue(s: string, i: number, consts: Map<string, string | null>): Value | null {
    i = skipSpace(s, i);
    const c = s[i];
    if (c === '"' || c === "'") return readQuoted(s, i);
    if (c === '`') return readTemplate(s, i, false, consts);
    if (s.startsWith('String.raw`', i)) return readTemplate(s, i + 10, true, consts);
    IDENT.lastIndex = i;
    const m = IDENT.exec(s);
    if (!m) return null;
    const v = consts.get(m[0]);
    return { value: typeof v === 'string' ? v : null, end: i + m[0].length };
}

/**
 * The properties of the object literal whose `{` is at `i`: each name with
 * its value when it is a string read here (null when not), and `{name}`
 * shorthand as the constant of that name.
 */
function readObject(s: string, i: number, consts: Map<string, string | null>): { props: Map<string, string | null>; end: number } {
    const props = new Map<string, string | null>();
    let depth = 0;
    let j = i;
    let expectKey = false;
    while (j < s.length) {
        const c = s[j];
        if (c === '"' || c === "'") {
            j = readQuoted(s, j).end;
            continue;
        }
        if (c === '`') {
            j = readTemplate(s, j, false, consts).end;
            continue;
        }
        if (c === '{' || c === '(' || c === '[') {
            depth++;
            if (depth === 1) expectKey = true;
            j++;
            continue;
        }
        if (c === '}' || c === ')' || c === ']') {
            depth--;
            j++;
            if (depth === 0) return { props, end: j };
            continue;
        }
        if (depth === 1 && c === ',') {
            expectKey = true;
            j++;
            continue;
        }
        if (depth === 1 && expectKey && /[A-Za-z_$]/.test(c)) {
            IDENT.lastIndex = j;
            const name = IDENT.exec(s)![0];
            const after = skipSpace(s, j + name.length);
            expectKey = false;
            if (s[after] === ':') {
                const v = readValue(s, after + 1, consts);
                if (v) {
                    props.set(name, v.value);
                    j = v.end;
                } else {
                    props.set(name, null);
                    j = after + 1;
                }
                continue;
            }
            if (s[after] === ',' || s[after] === '}') {
                const v = consts.get(name);
                props.set(name, typeof v === 'string' ? v : null);
            }
            j = after;
            continue;
        }
        if (!SPACE.test(c)) expectKey = false;
        j++;
    }
    return { props, end: s.length };
}

export function parseCodexCell(js: string): CodexCell {
    const consts = new Map<string, string | null>();
    const decl = /\b(?:const|let|var)[ \t\n\r\v\f]+([A-Za-z_$][\w$]*)[ \t\n\r\v\f]*=/g;
    for (let m = decl.exec(js); m; m = decl.exec(js)) {
        // `const base = "…", wt = "…";` declares several names in one
        // statement: after a declarator ends at a `,` the next one starts
        // there, with no keyword of its own.
        let name: string | null = m[1];
        let from = decl.lastIndex;
        while (name !== null) {
            const v = readValue(js, from, consts);
            if (!v) {
                consts.set(name, null);
                break;
            }
            const k = skipSpace(js, v.end);
            const at = k < js.length ? js[k] : '';
            // Only a whole literal counts: `const a = "x" + y` is not "x".
            consts.set(name, at === '' || at === ';' || at === '\n' || at === ',' ? v.value : null);
            decl.lastIndex = v.end;
            if (at !== ',') break;
            const q = skipSpace(js, k + 1);
            IDENT.lastIndex = q;
            const next = IDENT.exec(js);
            const after = next ? skipSpace(js, q + next[0].length) : -1;
            name = next && js[after] === '=' && js[after + 1] !== '=' ? next[0] : null;
            from = after + 1;
        }
    }

    const commands: CodexCellCommand[] = [];
    const tools: string[] = [];
    let polls = true;
    const call = /\btools\.([A-Za-z0-9_]+)[ \t\n\r\v\f]*\(/g;
    for (let m = call.exec(js); m; m = call.exec(js)) {
        const name = m[1];
        tools.push(name);
        const open = skipSpace(js, call.lastIndex);
        const props = js[open] === '{' ? readObject(js, open, consts).props : new Map<string, string | null>();
        if (name === 'exec_command') {
            const justification = props.get('sandbox_permissions') === 'require_escalated' ? (props.get('justification') ?? '') : undefined;
            commands.push({ command: props.get('cmd') ?? '', ...(justification !== undefined ? { justification } : {}) });
        }
        if (name !== 'write_stdin' || props.get('chars') !== '') polls = false;
    }
    return { commands, tools, polls: polls && tools.length > 0 };
}

/** One command of a cell, as the cell's own output reports it. */
export interface CodexCellResult {
    /** Where the command sat in the cell (`Promise.allSettled`'s index). */
    index: number;
    /** What it printed, when it finished. */
    output?: string;
    /** Its exit code, when it finished. */
    exit_code?: number;
    /** Set when it is still going in the background (`session_id`). */
    running?: boolean;
    /** Why it did not run, when it did not. */
    reason?: string;
}

/**
 * The commands a completed cell reports, one `[index,{…}]` line each:
 * `{"chunk_id":"…","exit_code":0,"output":"…"}` once one finished, or
 * `{"chunk_id":"…","session_id":25916,"output":""}` while it still runs.
 */
function codexCellResults(text: string): CodexCellResult[] {
    const out: CodexCellResult[] = [];
    for (const line of text.split('\n')) {
        const t = line.trim();
        if (!/^\[\d+,/.test(t)) continue;
        let v: unknown;
        try {
            v = JSON.parse(t);
        } catch {
            continue;
        }
        if (!Array.isArray(v) || v.length < 2 || typeof v[0] !== 'number') continue;
        const val = v[1];
        if (typeof val === 'string') {
            if (val) out.push({ index: v[0], reason: val });
            continue;
        }
        if (!val || typeof val !== 'object') continue;
        const o = val as Record<string, unknown>;
        const r: CodexCellResult = { index: v[0] };
        if (typeof o.output === 'string') r.output = o.output;
        if (typeof o.exit_code === 'number') r.exit_code = o.exit_code;
        else if (typeof o.session_id === 'number') r.running = true;
        if (typeof o.reason === 'string') r.reason = o.reason;
        out.push(r);
    }
    return out;
}

/**
 * Codex wraps what a cell printed in a header (`Script completed\nWall time
 * 1.1 seconds\nOutput:\n`); `state` is how the cell ended, or `running` when
 * it handed back with commands still going (and its cell ID for a `wait`).
 */
export function codexCellOutput(text: string): {
    state: 'completed' | 'failed' | 'running' | null;
    cell?: string;
    text: string;
    results: CodexCellResult[];
} {
    const m = /^Script (completed|failed|running with cell ID ([^ \t\n\r\v\f]+))\r?\n(?:Wall time [^\n]*\n)?(?:Output:\r?\n)?/.exec(text);
    if (!m) return { state: null, text, results: [] };
    const state = m[1] === 'completed' ? 'completed' : m[1] === 'failed' ? 'failed' : 'running';
    const body = text.slice(m[0].length);
    return { state, ...(m[2] ? { cell: m[2] } : {}), text: body, results: codexCellResults(body) };
}
