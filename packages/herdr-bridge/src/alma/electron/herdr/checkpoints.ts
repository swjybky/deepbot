import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Snapshots of a chat's working tree, for rewinding its code to where it
 * stood before a message (Claude Code's /rewind, for every agent).
 *
 * Each git worktree an agent works in gets a shadow repository of its own
 * under Alma's data folder: its objects borrow the worktree's through
 * `alternates`, its index starts as a copy of the worktree's (so the first
 * snapshot only hashes what changed), and a snapshot is `git add -A` +
 * `write-tree` against that shadow index. The worktree's own index, refs
 * and stash are never touched. Ignored files are left out, as are untracked
 * files over BIG_FILE; a restore leaves both where they are.
 */

const BIG_FILE = 8 * 1024 * 1024;
/** A worktree with more untracked files than this (an unignored node_modules) isn't snapshotted. */
const MAX_UNTRACKED = 20_000;
const KEEP = 400;
const KEEP_MS = 30 * 24 * 3600_000;
const GIT_TIMEOUT_MS = 30_000;
/** Snapshots of one worktree closer together than this are one. */
const COALESCE_MS = 1_500;

export interface Checkpoint {
    at: number;
    tree: string;
}

export interface CheckpointChanges {
    files: number;
    insertions: number;
    deletions: number;
    /** Up to a few of the files that change, relative to the worktree. */
    paths: string[];
}

interface Repo {
    root: string;
    gitDir: string;
    commonDir: string;
    shadow: string;
}

type Git = (args: string[], opts: { cwd: string; env?: Record<string, string>; input?: string }) => Promise<string>;

const runGit: Git = (args, opts) =>
    new Promise((resolve, reject) => {
        const child = execFile(
            'git',
            args,
            { cwd: opts.cwd, env: { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
            (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]}: ${String(stderr || err.message).trim()}`)) : resolve(stdout))
        );
        if (opts.input !== undefined) child.stdin?.end(opts.input);
    });

export class HerdrCheckpoints {
    private readonly repos = new Map<string, Promise<Repo | null>>();
    private readonly queue = new Map<string, Promise<unknown>>();
    private readonly last = new Map<string, { at: number; snap: Promise<Checkpoint | null> }>();

    constructor(
        private readonly dir: string,
        private readonly git: Git = runGit,
        private readonly now: () => number = Date.now
    ) {}

    /** Snapshots the worktree `cwd` is in; null where there's none (not a git worktree, too big). */
    async snapshot(cwd: string): Promise<Checkpoint | null> {
        const repo = await this.repo(cwd);
        if (!repo) return null;
        const recent = this.last.get(repo.root);
        if (recent && this.now() - recent.at < COALESCE_MS) return recent.snap;
        const snap = this.serial(repo.root, () => this.take(repo));
        this.last.set(repo.root, { at: this.now(), snap });
        return snap;
    }

    /** The snapshots of the worktree `cwd` is in, oldest first. */
    async list(cwd: string): Promise<Checkpoint[]> {
        const repo = await this.repo(cwd);
        return repo ? readLog(repo.shadow) : [];
    }

    /** What restoring `tree` would change in the worktree as it is now. */
    async changes(cwd: string, tree: string): Promise<CheckpointChanges | null> {
        const repo = await this.repo(cwd);
        if (!repo) return null;
        return this.serial(repo.root, async () => {
            const now = await this.take(repo, false);
            if (!now) return null;
            return this.diff(repo, now.tree, tree);
        });
    }

    /**
     * Puts the worktree back as it was at `tree`. What it is now is
     * snapshotted first, so a restore can itself be undone. Resolves with
     * what changed.
     */
    async restore(cwd: string, tree: string): Promise<{ changes: CheckpointChanges; before: Checkpoint }> {
        const repo = await this.repo(cwd);
        if (!repo) throw new Error('not a git worktree');
        return this.serial(repo.root, async () => {
            const before = await this.take(repo);
            if (!before) throw new Error('could not snapshot the worktree first');
            const changes = await this.diff(repo, before.tree, tree);
            // The shadow index holds `before`: --reset -u removes what `before`
            // has and `tree` doesn't, and writes what differs.
            await this.git(['read-tree', '--reset', '-u', tree], { cwd: repo.root, env: env(repo) });
            this.last.delete(repo.root);
            return { changes, before };
        });
    }

    private async diff(repo: Repo, from: string, to: string): Promise<CheckpointChanges> {
        if (from === to) return { files: 0, insertions: 0, deletions: 0, paths: [] };
        const out = await this.git(['diff-tree', '-r', '--numstat', '--no-renames', from, to], { cwd: repo.root, env: env(repo) });
        const c: CheckpointChanges = { files: 0, insertions: 0, deletions: 0, paths: [] };
        for (const line of out.split('\n')) {
            const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
            if (!m) continue;
            c.files++;
            c.insertions += m[1] === '-' ? 0 : Number(m[1]);
            c.deletions += m[2] === '-' ? 0 : Number(m[2]);
            if (c.paths.length < 5) c.paths.push(m[3]);
        }
        return c;
    }

    private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const prev = this.queue.get(key) ?? Promise.resolve();
        const run = prev.catch(() => {}).then(fn);
        const tail = run.catch(() => {});
        this.queue.set(key, tail);
        void tail.then(() => {
            if (this.queue.get(key) === tail) this.queue.delete(key);
        });
        return run;
    }

    private async take(repo: Repo, log = true): Promise<Checkpoint | null> {
        const e = env(repo);
        const untracked = (await this.git(['ls-files', '-o', '--exclude-standard', '-z'], { cwd: repo.root, env: e })).split('\0').filter(Boolean);
        if (untracked.length > MAX_UNTRACKED) return null;
        const big = untracked.filter(f => {
            try {
                return fs.statSync(path.join(repo.root, f)).size > BIG_FILE;
            } catch {
                return false;
            }
        });
        if (big.length) fs.appendFileSync(path.join(repo.shadow, 'info', 'exclude'), big.map(f => `/${f.replace(/([*?[\\!#])/g, '\\$1')}\n`).join(''));
        await this.git(['add', '-A', '--ignore-errors', '--', '.'], { cwd: repo.root, env: e }).catch(err => {
            // A file that vanished between the listing and the add: what was added still counts.
            if (!/unable to (stat|index)|No such file/i.test(String(err))) throw err;
        });
        const tree = (await this.git(['write-tree'], { cwd: repo.root, env: e })).trim();
        if (!/^[0-9a-f]{40,64}$/.test(tree)) return null;
        const cp = { at: this.now(), tree };
        if (log) appendLog(repo.shadow, cp);
        return cp;
    }

    private repo(cwd: string): Promise<Repo | null> {
        let r = this.repos.get(cwd);
        if (!r) {
            r = this.open(cwd).catch(() => null);
            this.repos.set(cwd, r);
            // A folder that wasn't a worktree may become one; look again later.
            void r.then(v => {
                if (!v) setTimeout(() => this.repos.delete(cwd), 60_000).unref?.();
            });
        }
        return r;
    }

    private async open(cwd: string): Promise<Repo | null> {
        if (!fs.existsSync(cwd)) return null;
        const out = (await this.git(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'], { cwd })).trim().split('\n');
        if (out.length < 3) return null;
        const [root, gitDir, commonDir] = out;
        const shadow = path.join(this.dir, crypto.createHash('sha1').update(root).digest('hex').slice(0, 20));
        if (!fs.existsSync(path.join(shadow, 'HEAD'))) {
            fs.mkdirSync(path.dirname(shadow), { recursive: true });
            const tmp = `${shadow}.tmp-${process.pid}`;
            fs.rmSync(tmp, { recursive: true, force: true });
            await this.git(['init', '-q', '--bare', tmp], { cwd: this.dir });
            await this.git(['--git-dir', tmp, 'config', 'core.bare', 'false'], { cwd: this.dir });
            await this.git(['--git-dir', tmp, 'config', 'gc.auto', '0'], { cwd: this.dir });
            fs.mkdirSync(path.join(tmp, 'objects', 'info'), { recursive: true });
            fs.writeFileSync(path.join(tmp, 'objects', 'info', 'alternates'), `${path.join(commonDir, 'objects')}\n`);
            fs.mkdirSync(path.join(tmp, 'info'), { recursive: true });
            let exclude = '';
            try {
                exclude = fs.readFileSync(path.join(commonDir, 'info', 'exclude'), 'utf8');
            } catch {}
            fs.writeFileSync(path.join(tmp, 'info', 'exclude'), exclude.endsWith('\n') || !exclude ? exclude : exclude + '\n');
            // The worktree's own index, for its stat cache: the first add only hashes what changed.
            try {
                fs.copyFileSync(path.join(gitDir, 'index'), path.join(tmp, 'index'));
            } catch {}
            fs.writeFileSync(path.join(tmp, 'alma-root'), `${root}\n`);
            try {
                fs.renameSync(tmp, shadow);
            } catch {
                fs.rmSync(tmp, { recursive: true, force: true });
                if (!fs.existsSync(path.join(shadow, 'HEAD'))) return null;
            }
        }
        return { root, gitDir, commonDir, shadow };
    }
}

function env(repo: Repo): Record<string, string> {
    return { GIT_DIR: repo.shadow, GIT_WORK_TREE: repo.root, GIT_INDEX_FILE: path.join(repo.shadow, 'index') };
}

function logFile(shadow: string): string {
    return path.join(shadow, 'alma-checkpoints.jsonl');
}

function readLog(shadow: string): Checkpoint[] {
    let text = '';
    try {
        text = fs.readFileSync(logFile(shadow), 'utf8');
    } catch {
        return [];
    }
    const out: Checkpoint[] = [];
    for (const line of text.split('\n')) {
        try {
            const c = JSON.parse(line) as Checkpoint;
            if (typeof c?.at === 'number' && typeof c.tree === 'string') out.push(c);
        } catch {}
    }
    return out;
}

function appendLog(shadow: string, cp: Checkpoint): void {
    const file = logFile(shadow);
    fs.appendFileSync(file, `${JSON.stringify(cp)}\n`);
    let size = 0;
    try {
        size = fs.statSync(file).size;
    } catch {}
    // ~80 bytes a line: trim now and then, not on every snapshot.
    if (size < KEEP * 2 * 80) return;
    const keep = readLog(shadow)
        .filter(c => cp.at - c.at < KEEP_MS)
        .slice(-KEEP);
    fs.writeFileSync(`${file}.tmp`, keep.map(c => JSON.stringify(c)).join('\n') + '\n');
    fs.renameSync(`${file}.tmp`, file);
}

/**
 * The snapshot that shows the code as it was when the user sent a message:
 * the last one taken after the agent's previous activity (`after`) and
 * before its first activity in answer (`before`, null while there's none).
 */
export function checkpointFor(list: Checkpoint[], after: number | null, before: number | null): Checkpoint | null {
    let best: Checkpoint | null = null;
    for (const c of list) {
        if (after !== null && c.at < after) continue;
        if (before !== null && c.at >= before) continue;
        if (!best || c.at >= best.at) best = c;
    }
    return best;
}
