/**
 * Rewinding a chat to before one of the user's messages, as Claude Code's
 * /rewind does, for every agent Alma can reopen: the conversation goes on
 * from a copy of the session cut just before that message (a new session;
 * the old one stays as it was), and the code can go back to the snapshot
 * Alma took then (checkpoints.ts).
 *
 * Each agent keeps its session its own way, so the cut is made its own way:
 *
 * - Claude Code: the lines before the message, with the session id changed
 *   (`claude --resume <new>` reads the last message as the leaf).
 * - Codex: the rollout up to the `task_started` of the turn the message
 *   began, with the session_meta's id changed (`codex resume <new>`).
 * - pi and omp: a branched session, as pi's own /fork writes one: a new
 *   header naming the old file, then the entries leading to the message.
 * - Antigravity (agy) rewinds itself (`/rewind`); see agyRewindKeys.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HerdrChatImage, HerdrChatItem, HerdrTranscript } from './transcript';

export type RewindMode = 'both' | 'conversation' | 'code';

/** A message the chat can be rewound to. */
export interface RewindPoint {
    id: string;
    text: string;
    time?: string;
    images?: HerdrChatImage[];
    /** Where the message's line starts and ends in the session file (-1 for agy, which rewinds itself). */
    at: number;
    end: number;
    /** When the agent was last busy before the message, and first busy after it (ms; null when it wasn't). */
    activityBefore: number | null;
    activityAfter: number | null;
}

const NEWLINE = 0x0a;
const CHUNK = 4 * 1024 * 1024;
const ACTIVE = new Set<HerdrChatItem['kind']>(['assistant', 'thinking', 'tool']);

function timeOf(s: string | undefined): number | null {
    if (!s) return null;
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
}

/**
 * Calls `fn` with every whole line of `file` from `from` on and where it
 * starts; returns where the first line not read yet starts.
 */
function eachLine(file: string, fn: (line: Buffer, at: number) => void, from = 0): number {
    const fd = fs.openSync(file, 'r');
    try {
        const size = fs.fstatSync(fd).size;
        let carry = Buffer.alloc(0);
        let base = from;
        for (let pos = from; pos < size; ) {
            const n = Math.min(CHUNK, size - pos);
            const chunk = Buffer.alloc(n);
            fs.readSync(fd, chunk, 0, n, pos);
            pos += n;
            const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
            let start = 0;
            for (;;) {
                const nl = buf.indexOf(NEWLINE, start);
                if (nl < 0) break;
                if (nl > start) fn(buf.subarray(start, nl), base + start);
                start = nl + 1;
            }
            carry = Buffer.from(buf.subarray(start));
            base += start;
        }
        // A last line still being written is left out: it isn't whole yet.
        return base;
    } finally {
        fs.closeSync(fd);
    }
}

/**
 * The user's messages in a session file, oldest first, with what the agent
 * did around each. Queued messages (taken in mid-turn) aren't points: the
 * turn they joined had already begun.
 */
export function rewindPoints(transcript: HerdrTranscript): RewindPoint[] {
    if (transcript.format === 'agy') return agyPoints(transcript);
    const points: RewindPoint[] = [];
    let lastActive: number | null = null;
    eachLine(transcript.path, (line, at) => {
        let items: HerdrChatItem[];
        try {
            items = transcript.parse(line, null);
        } catch {
            return;
        }
        for (const it of items) {
            if (it.kind === 'user' && !it.queued) {
                points.push({
                    id: it.id,
                    text: it.text ?? '',
                    time: it.time,
                    images: it.images,
                    at,
                    end: at + line.length,
                    activityBefore: lastActive,
                    activityAfter: null,
                });
            } else if (ACTIVE.has(it.kind)) {
                const t = timeOf(it.time);
                if (t === null) continue;
                lastActive = t;
                for (let i = points.length - 1; i >= 0 && points[i].activityAfter === null; i--) points[i].activityAfter = t;
            }
        }
    });
    return points;
}

/** A message the user sent, as the chat's message rail lists it. */
export interface ChatTurn {
    id: string;
    text: string;
    /** Sent while the agent worked and taken in mid-turn: a bubble of its own, not a new turn. */
    queued?: true;
}

/** What a rail mark carries of a message: enough for its card. */
const TURN_TEXT = 400;

interface TurnIndex {
    size: number;
    end: number;
    turns: ChatTurn[];
    /** agy: the branch read (`agyBranch`); a rewind, in the file or only in agy's index, changes it. */
    branch?: string;
}

const turnIndexes = new Map<string, TurnIndex>();

/**
 * Every message the user sent in the session, oldest first: the rail's
 * marks. The chat holds only the pages read so far, so marks taken from it
 * left out everything before them and numbered the rest from there. A
 * session file only grows, so what was read is kept and only what came
 * after it is read again; a file that shrank (rewritten) is read anew.
 */
export function chatTurns(transcript: HerdrTranscript): ChatTurn[] {
    const clip = (id: string, text: string, queued?: boolean): ChatTurn => ({ id, text: text.length > TURN_TEXT ? text.slice(0, TURN_TEXT) : text, ...(queued ? { queued: true as const } : {}) });
    const size = fs.statSync(transcript.path).size;
    let known = turnIndexes.get(transcript.path);
    if (transcript.format === 'agy') {
        // Read whole only the first time, or when the file shrank or was
        // rewound: a weeks-long agy session's file parsed anew for every
        // message sent held the server up each time (X: @Orz_C).
        const branch = transcript.agyBranch();
        if (!known || size < known.size || known.branch !== branch) {
            const page = transcript.readBefore(-1, Number.MAX_SAFE_INTEGER);
            known = { size, end: page.end, turns: agyTurns(page.items).map(t => clip(t.id, t.text)), branch };
        } else if (size !== known.size) {
            const read = transcript.readFrom(known.end, new Map());
            // A step held back for its whole copy is read on the next call.
            known = { size: read.offset < size ? -1 : size, end: read.offset, turns: known.turns.concat(agyTurns(read.items).map(t => clip(t.id, t.text))), branch };
        } else {
            return known.turns;
        }
        remember(transcript.path, known);
        return known.turns;
    }
    if (!known || size < known.size) known = { size: 0, end: 0, turns: [] };
    if (size !== known.size) {
        const turns = known.turns.slice();
        const end = eachLine(
            transcript.path,
            line => {
                let items: HerdrChatItem[];
                try {
                    items = transcript.parse(line, null);
                } catch {
                    return;
                }
                for (const it of items) if (it.kind === 'user') turns.push(clip(it.id, it.text ?? '', it.queued));
            },
            known.end
        );
        known = { size, end, turns };
        remember(transcript.path, known);
    }
    return known.turns;
}

function remember(file: string, known: TurnIndex): void {
    turnIndexes.delete(file);
    turnIndexes.set(file, known);
    // A handful of sessions are open at a time; the oldest goes first.
    if (turnIndexes.size > 32) turnIndexes.delete(turnIndexes.keys().next().value!);
}

/** The messages the user sent among agy's items; one taken in mid-turn is no turn of its own. */
function agyTurns(items: HerdrChatItem[]): { id: string; text: string }[] {
    return items.filter(it => it.kind === 'user' && !it.queued).map(it => ({ id: it.id, text: it.text ?? '' }));
}

/** agy's points, as its chat shows them (its own rewinds already applied). */
function agyPoints(transcript: HerdrTranscript): RewindPoint[] {
    const items = transcript.readBefore(-1, Number.MAX_SAFE_INTEGER).items;
    const points: RewindPoint[] = [];
    let lastActive: number | null = null;
    for (const it of items) {
        if (it.kind === 'user' && !it.queued) {
            points.push({ id: it.id, text: it.text ?? '', time: it.time, images: it.images, at: -1, end: -1, activityBefore: lastActive, activityAfter: null });
        } else if (ACTIVE.has(it.kind)) {
            const t = timeOf(it.time);
            if (t === null) continue;
            lastActive = t;
            for (let i = points.length - 1; i >= 0 && points[i].activityAfter === null; i--) points[i].activityAfter = t;
        }
    }
    return points;
}

/**
 * The window a code snapshot for `p` must fall in: after the agent last
 * worked before the message, and before it began on it. A first message
 * looks back no further than a few minutes, so a snapshot of some other
 * chat in the same worktree days before isn't taken for its start.
 */
export function checkpointWindow(p: RewindPoint): { after: number | null; before: number | null } {
    const sent = timeOf(p.time);
    const after = p.activityBefore ?? (sent !== null ? sent - 5 * 60_000 : null);
    return { after, before: p.activityAfter };
}

export interface Fork {
    /** The new session: its id (Claude Code, Codex) or file (pi, omp). */
    session: string;
    /** The id herdr names the pane's session by. */
    sessionId: string;
    file: string;
}

function readRange(file: string, start: number, end: number): Buffer {
    const fd = fs.openSync(file, 'r');
    try {
        const b = Buffer.alloc(end - start);
        fs.readSync(fd, b, 0, b.length, start);
        return b;
    } finally {
        fs.closeSync(fd);
    }
}

/** Lines of `buf` as [start, end) pairs. */
function lineSpans(buf: Buffer): [number, number][] {
    const out: [number, number][] = [];
    for (let pos = 0; pos < buf.length; ) {
        let nl = buf.indexOf(NEWLINE, pos);
        if (nl < 0) nl = buf.length;
        if (nl > pos) out.push([pos, nl]);
        pos = nl + 1;
    }
    return out;
}

function writeNew(file: string, data: string | Buffer): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    fs.renameSync(tmp, file);
}

/** A copy of Claude Code's session `file` up to the message at `at`, as a new session. */
export function forkClaude(file: string, at: number, newId: string = crypto.randomUUID()): Fork {
    const head = readRange(file, 0, at);
    const spans = lineSpans(head);
    let cut = spans.length;
    // What it wrote for the prompt just before it: the file-history snapshot, a dequeued prompt.
    while (cut > 0) {
        const [s, e] = spans[cut - 1];
        const line = head.subarray(s, e).toString('utf8');
        let type: string | undefined;
        try {
            type = (JSON.parse(line) as { type?: string }).type;
        } catch {
            break;
        }
        if (!(type === 'file-history-snapshot' || type === 'queue-operation' || (type && type.startsWith('api-request')))) break;
        cut--;
    }
    const kept = cut === 0 ? '' : head.subarray(0, spans[cut - 1][1]).toString('utf8') + '\n';
    const out = kept.replace(/"sessionId":"[0-9a-fA-F-]{8,}"/g, `"sessionId":"${newId}"`);
    const dest = path.join(path.dirname(file), `${newId}.jsonl`);
    writeNew(dest, out);
    return { session: newId, sessionId: newId, file: dest };
}

/** Whether a Codex rollout line shows the agent at work (a reply, a tool call, reasoning). */
function codexActive(line: string): boolean {
    if (!line.includes('"response_item"')) return false;
    return /"type":"(function_call|custom_tool_call|local_shell_call|reasoning|web_search_call)"/.test(line) || /"role":"assistant"/.test(line);
}

function pad(n: number): string {
    return String(n).padStart(2, '0');
}

/** A copy of Codex's rollout `file` up to the turn the message at `at` began, as a new session. */
export function forkCodex(file: string, at: number, newId: string = crypto.randomUUID(), now = new Date()): Fork {
    const head = readRange(file, 0, at);
    const spans = lineSpans(head);
    if (spans.length === 0) throw new Error('the session has no header');
    let cut = spans.length;
    // Back to the turn's start, unless the message was sent into a turn already under way.
    for (let i = spans.length - 1; i > 0; i--) {
        const line = head.subarray(spans[i][0], spans[i][1]).toString('utf8');
        if (codexActive(line)) break;
        if (line.includes('"task_started"') && /"type":"event_msg"/.test(line)) {
            cut = i;
            break;
        }
    }
    const first = JSON.parse(head.subarray(spans[0][0], spans[0][1]).toString('utf8')) as { type?: string; payload?: Record<string, unknown> };
    if (first?.type !== 'session_meta' || !first.payload) throw new Error('the session has no session_meta');
    first.payload.id = newId;
    if ('session_id' in first.payload) first.payload.session_id = newId;
    const rest = cut > 1 ? head.subarray(spans[1][0], spans[cut - 1][1]).toString('utf8') + '\n' : '';
    const out = JSON.stringify(first) + '\n' + rest;
    // Codex looks sessions up by date folder under its sessions root.
    const i = file.lastIndexOf(`${path.sep}sessions${path.sep}`);
    const root = i >= 0 ? file.slice(0, i + `${path.sep}sessions`.length) : path.dirname(file);
    const day = path.join(root, String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
    const dest = path.join(day, `rollout-${stamp}-${newId}.jsonl`);
    writeNew(dest, out);
    return { session: newId, sessionId: newId, file: dest };
}

interface PiEntry {
    type?: string;
    id?: string;
    parentId?: string | null;
}

/** pi's (or omp's) session `file` branched off at `messageId` (`before`: exclude it; else include it), or at the latest leaf when `messageId` is null. */
export function forkPi(file: string, messageId: string | null, newId: string = crypto.randomUUID(), now = new Date(), includeTarget = false): Fork {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    let header = -1;
    const entries = new Map<string, { i: number; e: PiEntry }>();
    let lastId: string | null = null;
    const parsed: (PiEntry | null)[] = lines.map((line, i) => {
        if (!line.trim()) return null;
        try {
            const e = JSON.parse(line) as PiEntry;
            if (e?.type === 'session' && header < 0) header = i;
            else if (typeof e?.id === 'string') {
                entries.set(e.id, { i, e });
                lastId = e.id;
            }
            return e;
        } catch {
            return null;
        }
    });
    if (header < 0) throw new Error('the session has no header');
    const targetId = messageId ?? lastId;
    const target = targetId ? entries.get(targetId) : undefined;
    if (!target) throw new Error('the message is not in the session');
    const chain: number[] = [];
    if (includeTarget || messageId === null) chain.push(target.i);
    const seen = new Set<string>(targetId ? [targetId] : []);
    for (let id = target.e.parentId ?? null; id && !seen.has(id); ) {
        seen.add(id);
        const hit = entries.get(id);
        if (!hit) break;
        chain.push(hit.i);
        id = hit.e.parentId ?? null;
    }
    chain.sort((a, b) => a - b);
    const out: string[] = [];
    // Lines outside the tree before the header (omp's title) stay.
    for (let i = 0; i < header; i++) {
        const e = parsed[i];
        if (e && e.parentId === undefined && e.type !== 'session') out.push(lines[i]);
    }
    const h = { ...(parsed[header] as Record<string, unknown>), id: newId, timestamp: now.toISOString(), parentSession: file };
    out.push(JSON.stringify(h));
    for (const i of chain) out.push(lines[i]);
    const dest = path.join(path.dirname(file), `${now.toISOString().replace(/[:.]/g, '-')}_${newId}.jsonl`);
    writeNew(dest, out.join('\n') + '\n');
    return { session: dest, sessionId: newId, file: dest };
}

/** pi's (or omp's) session `file` branched off at its latest entry (the whole conversation up to now). */
export function forkPiTail(file: string, newId: string = crypto.randomUUID(), now = new Date()): Fork {
    return forkPi(file, null, newId, now, true);
}

/**
 * The keys that pick a message in agy's /rewind list. The list has the
 * branch's messages oldest first and a "(current)" row under them, which
 * it opens on; `back` is how many messages from the end the one wanted is
 * (1 for the last).
 */
export function agyRewindKeys(back: number): string[] {
    return Array.from({ length: Math.max(1, back) }, () => 'up');
}

/** The row agy's /rewind list has selected, out of its screen; null when the list isn't up. */
export function agySelectedRow(screen: string): string | null {
    const lines = screen.split('\n');
    const top = lines.findIndex(l => /^\s*Rewind Conversation\b/.test(l));
    if (top < 0) return null;
    for (let i = top + 1; i < lines.length; i++) {
        const m = /^\s*[>❯›]\s+(.*\S)\s*$/.exec(lines[i]);
        if (m) return m[1];
    }
    return null;
}

/** Whether agy's row (one line, cut to the screen) shows `text`. */
export function agyRowMatches(row: string, text: string): boolean {
    const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
    const r = norm(row).replace(/(…|\.\.\.)$/, '');
    const t = norm(text);
    if (!r || !t) return false;
    const n = Math.min(r.length, t.length, 40);
    return n > 0 && r.slice(0, n) === t.slice(0, n);
}
