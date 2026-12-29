// Whether each agent's folder has landed: its changes are all in the remote's
// default branch (origin/HEAD, else origin/main or origin/master), or it
// still holds uncommitted changes or commits the default branch doesn't have.
// The desktop marks each chat's sidebar row with it, so a chat whose work was
// never merged (and so never released) doesn't go unnoticed.
//
// Only git, never the network: origin/<default> is as fresh as the last
// fetch or push from any checkout of the repository. A branch squash-merged
// on GitHub still reads as landed once the ref is fresh, because a branch
// counts as landed when merging it into the default branch changes nothing,
// or when every line it changed is in the default branch, or was there and
// has been changed again since (landsByContent).
//
// A folder can hold many chats (a project's main checkout): its uncommitted
// changes count only on the chats that ran when they were written
// (landedOwn), not on every chat that ever opened it.

import { execFile } from 'child_process';
import fs from 'fs';
import path from 'path';

export type HerdrLandedState = 'dirty' | 'ahead' | 'landed';

export interface HerdrLanded {
    /** dirty: uncommitted changes; ahead: commits the default branch lacks; landed: neither. */
    state: HerdrLandedState;
    /** The branch checked out, '' when detached. */
    branch: string;
    /** The remote default branch compared against, e.g. "origin/main". */
    base: string;
    /** Commits on HEAD not in base (0 when their changes are all there anyway). */
    ahead: number;
    /** Changed, added or untracked paths in the working tree. */
    changes: number;
}

/** Runs git in a folder; resolves its stdout, rejects on a non-zero exit. */
export type GitRun = (args: string[], cwd: string) => Promise<string>;

const defaultRun: GitRun = (args, cwd) =>
    new Promise((resolve, reject) => {
        execFile(
            'git',
            // No optional locks: a status must never hold the index lock an agent's commit wants.
            ['--no-optional-locks', ...args],
            { cwd, timeout: 15_000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
            (err, stdout) => (err ? reject(err) : resolve(String(stdout)))
        );
    });

const TTL = 15_000;

/** The remote default branch's ref, e.g. "origin/main"; '' when there is none. */
async function baseOf(run: GitRun, cwd: string): Promise<string> {
    const head = (await run(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], cwd).catch(() => '')).trim();
    if (head.startsWith('origin/')) return head;
    for (const ref of ['origin/main', 'origin/master']) {
        const ok = await run(['rev-parse', '--verify', '-q', ref + '^{commit}'], cwd).then(
            () => true,
            () => false
        );
        if (ok) return ref;
    }
    return '';
}

/** What cwd holds that base doesn't; null when it isn't a repository with a remote default branch. */
export async function landedOf(cwd: string, run: GitRun = defaultRun): Promise<HerdrLanded | null> {
    return (await landedRead(cwd, run))?.value ?? null;
}

/** landedOf, with when each of its changes was last written (landedTimes). */
async function landedRead(cwd: string, run: GitRun): Promise<{ value: HerdrLanded; times: number[] } | null> {
    let branch: string;
    let top = '';
    try {
        const lines = (await run(['rev-parse', '--abbrev-ref', 'HEAD', '--show-toplevel'], cwd)).split('\n');
        branch = lines[0].trim();
        top = (lines[1] ?? '').trim();
    } catch {
        return null; // not a repository, or no commit yet
    }
    if (branch === 'HEAD') branch = '';
    const base = await baseOf(run, cwd);
    if (!base) return null;
    const status = await run(['status', '--porcelain'], cwd).catch(() => null);
    if (status === null) return null;
    const lines = status.split('\n').filter(l => l.trim());
    const changes = lines.length;
    let ahead = Number.parseInt((await run(['rev-list', '--count', base + '..HEAD'], cwd).catch(() => '0')).trim(), 10) || 0;
    if (ahead > 0 && ((await mergesToNothing(run, cwd, base)) || (await landsByContent(run, cwd, base)))) ahead = 0;
    const times = top ? landedTimes(top, lines) : lines.map(() => 0);
    return { value: { state: changes > 0 ? 'dirty' : ahead > 0 ? 'ahead' : 'landed', branch, base, ahead, changes }, times };
}

/** A pane with its folder and its chat's time (ms): since its session began, active when it last moved. */
export interface LandedPane {
    pane: string;
    cwd: string;
    since?: number;
    active?: number;
}

/** How far outside a chat's time a change may have been written and still be its: last_active is to the minute. */
const OWN_SLACK = 2 * 60_000;

/**
 * The folder's state as the chat p has it: only the changes written within
 * p's time count (times from landedTimes; 0, not known, counts on every chat).
 */
export function landedOwn(l: HerdrLanded, times: number[], p: LandedPane): HerdrLanded {
    const since = p.since ?? 0;
    const active = p.active ?? 0;
    if (l.state !== 'dirty' || (since <= 0 && active <= 0) || times.length !== l.changes) return l;
    const own = times.filter(t => t <= 0 || ((since <= 0 || t >= since - OWN_SLACK) && (active <= 0 || t <= active + OWN_SLACK))).length;
    if (own === l.changes) return l;
    return { ...l, changes: own, state: own > 0 ? 'dirty' : l.ahead > 0 ? 'ahead' : 'landed' };
}

/** How many changes landedTimes looks at; the rest count on every chat. */
const MAX_STAT = 1000;

/**
 * When each change git status --porcelain listed was last written (ms),
 * from top, the work tree's top folder: a deleted file's folder's time. 0
 * when it can't tell.
 */
export function landedTimes(top: string, lines: string[]): number[] {
    return lines.map((l, i) => {
        if (i >= MAX_STAT || l.length < 4) return 0;
        let p = l.slice(3);
        if (l[0] === 'R' || l[0] === 'C') {
            const at = p.indexOf(' -> ');
            if (at >= 0) p = p.slice(at + 4);
        }
        p = gitUnquote(p);
        if (!p) return 0;
        let at = path.join(top, p.replace(/\/$/, ''));
        for (;;) {
            try {
                return Math.floor(fs.lstatSync(at).mtimeMs);
            } catch {
                const up = path.dirname(at);
                if (up === at || up.length < top.length) return 0;
                at = up;
            }
        }
    });
}

/** A path as git quotes one with unusual characters in it: "a\tb" and octal bytes ("\303\251"). */
function gitUnquote(p: string): string {
    if (p.length < 2 || p[0] !== '"' || p[p.length - 1] !== '"') return p;
    const bytes: number[] = [];
    const esc: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
    const body = Buffer.from(p.slice(1, -1), 'utf8');
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (c !== 92) {
            bytes.push(c);
            continue;
        }
        const n = String.fromCharCode(body[++i] ?? 0);
        if (/[0-7]/.test(n)) {
            bytes.push(Number.parseInt(body.subarray(i, i + 3).toString('latin1'), 8));
            i += 2;
        } else if (n in esc) bytes.push(esc[n]);
        else return '';
    }
    return Buffer.from(bytes).toString('utf8');
}

/** The most lines changed on a branch that landsByContent reads; a bigger branch keeps merge-tree's answer. */
const CONTENT_MAX = 50_000;

const DIFF = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U0'];

/**
 * Whether every line HEAD added or removed since it left base is so in base
 * too, or was so there once (base changed it again after a squash or
 * rebase). A handful of lines out of a thousand may differ: main took the
 * change and reworded a line of it.
 */
async function landsByContent(run: GitRun, cwd: string, base: string): Promise<boolean> {
    try {
        const mb = (await run(['merge-base', base, 'HEAD'], cwd)).trim();
        if (!mb) return false;
        if (shortstatLines(await run(['diff', '--shortstat', mb, 'HEAD'], cwd)) > CONTENT_MAX) return false;
        const ours = diffLineSet(await run(['diff', ...DIFF, mb, 'HEAD'], cwd));
        if (!ours.size) return false;
        const missing = new Set<string>();
        const paths = new Set<string>();
        for (const k of diffLineSet(await run(['diff', ...DIFF, base, 'HEAD'], cwd)).keys()) {
            if (ours.has(k)) {
                missing.add(k);
                paths.add(k.slice(0, k.indexOf('\0')));
            }
        }
        if (!missing.size) return true;
        if (paths.size > 200) return false;
        const was = diffLineSet(await run(['log', ...DIFF, '-p', '--format=', `${mb}..${base}`, '--', ...[...paths].map(p => ':(literal)' + p)], cwd));
        let left = 0;
        for (const k of missing) if (!was.has(k)) left++;
        return left === 0 || (left <= 3 && left * 1000 <= ours.size);
    } catch {
        return false;
    }
}

/** The insertions and deletions git diff --shortstat counts. */
function shortstatLines(s: string): number {
    let n = 0;
    for (const m of s.matchAll(/(\d+) (insertion|deletion)/g)) n += Number(m[1]);
    return n;
}

/**
 * The lines a -U0 patch (git diff or git log -p) adds and removes, as
 * "path\0sign\0text" (trimmed), leaving out those too short to tell one
 * change from another (fewer than four characters besides spaces).
 */
function diffLineSet(patch: string): Set<string> {
    const out = new Set<string>();
    let file = '';
    let minus = '';
    let header = false;
    for (const l of patch.split('\n')) {
        if (l.startsWith('diff --git ')) {
            header = true;
            file = minus = '';
            continue;
        }
        if (header && l.startsWith('--- ')) {
            minus = diffPath(l.slice(4), 'a/');
            continue;
        }
        if (header && l.startsWith('+++ ')) {
            file = diffPath(l.slice(4), 'b/') || minus;
            continue;
        }
        if (l.startsWith('@@')) {
            header = false;
            continue;
        }
        if (header || !file || !l || (l[0] !== '+' && l[0] !== '-')) continue;
        const text = l.slice(1).trim();
        if (text.replace(/\s/g, '').length >= 4) out.add(`${file}\0${l[0]}\0${text}`);
    }
    return out;
}

/** A ---/+++ line's path without its a/ or b/; '' for /dev/null. */
function diffPath(s: string, prefix: string): string {
    const p = gitUnquote(s.replace(/\t+$/, ''));
    if (p === '/dev/null') return '';
    return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

/**
 * Whether merging HEAD into base leaves base's tree as it is: HEAD's commits
 * are in base by content (squashed, rebased or cherry-picked there). Needs
 * git 2.38's merge-tree --write-tree; an older git, or a conflict, says no.
 */
async function mergesToNothing(run: GitRun, cwd: string, base: string): Promise<boolean> {
    try {
        const merged = (await run(['merge-tree', '--write-tree', base, 'HEAD'], cwd)).split('\n')[0].trim();
        const tree = (await run(['rev-parse', base + '^{tree}'], cwd)).trim();
        return !!merged && merged === tree;
    } catch {
        return false;
    }
}

interface Entry {
    at: number;
    value: Found;
    pending?: Promise<Found>;
}

type Found = { value: HerdrLanded; times: number[] } | null;

export class HerdrLandedCache {
    private cache = new Map<string, Entry>();
    private running = 0;
    private waiting: (() => void)[] = [];

    constructor(
        private run: GitRun = defaultRun,
        private now: () => number = Date.now,
        private limit = 4
    ) {}

    /**
     * Each pane's folder's state, by pane id; panes outside a repository with
     * a remote are left out. A pane with its chat's time (since, active) has
     * only the uncommitted changes written then (landedOwn).
     */
    async forPanes(panes: LandedPane[]): Promise<Record<string, HerdrLanded>> {
        const byCwd = new Map<string, LandedPane[]>();
        for (const p of panes) {
            if (!p.cwd) continue;
            const list = byCwd.get(p.cwd) ?? [];
            list.push(p);
            byCwd.set(p.cwd, list);
        }
        const out: Record<string, HerdrLanded> = {};
        const found = await Promise.all([...byCwd.keys()].map(cwd => this.read(cwd).catch(() => null)));
        [...byCwd.values()].forEach((list, i) => {
            const f = found[i];
            if (f) for (const p of list) out[p.pane] = landedOwn(f.value, f.times, p);
        });
        return out;
    }

    async forFolder(cwd: string): Promise<HerdrLanded | null> {
        return (await this.read(cwd))?.value ?? null;
    }

    private read(cwd: string): Promise<Found> {
        const hit = this.cache.get(cwd);
        if (hit?.pending) return hit.pending;
        if (hit && this.now() - hit.at < TTL) return Promise.resolve(hit.value);
        const pending = this.slot(() => landedRead(cwd, this.run)).then(
            value => {
                this.cache.set(cwd, { at: this.now(), value });
                return value;
            },
            () => {
                this.cache.set(cwd, { at: this.now(), value: hit?.value ?? null });
                return hit?.value ?? null;
            }
        );
        this.cache.set(cwd, { at: hit?.at ?? 0, value: hit?.value ?? null, pending });
        return pending;
    }

    private async slot<T>(fn: () => Promise<T>): Promise<T> {
        if (this.running >= this.limit) await new Promise<void>(r => this.waiting.push(r));
        this.running++;
        try {
            return await fn();
        } finally {
            this.running--;
            this.waiting.shift()?.();
        }
    }
}
