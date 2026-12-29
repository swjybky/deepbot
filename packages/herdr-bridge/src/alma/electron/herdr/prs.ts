// The pull request each agent's folder is on: the branch checked out in a
// pane's cwd, and the GitHub PR whose head it is (from `gh`). The phone and
// the desktop show it on the agent's row and offer Fix CI and Merge.
//
// One lookup per folder serves every pane in it and every client asking; an
// answer is kept a while (shorter for an open PR, whose checks move), so a
// list polled every minute costs a `gh` call per folder at most that often.

import { execFile } from 'child_process';

export type HerdrPRState = 'OPEN' | 'MERGED' | 'CLOSED';
export type HerdrPRChecks = 'pending' | 'success' | 'failure';

export interface HerdrPR {
    number: number;
    url: string;
    title: string;
    state: HerdrPRState;
    draft: boolean;
    branch: string;
    base: string;
    /** The checks rolled up; null when the PR has none. */
    checks: HerdrPRChecks | null;
    /** MERGEABLE, CONFLICTING or UNKNOWN. */
    mergeable: string;
    /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or null. */
    review: string | null;
}

/** Runs a command in a folder; resolves its stdout, rejects on a non-zero exit. */
export type Run = (cmd: string, args: string[], cwd: string) => Promise<string>;

const defaultRun: Run = (cmd, args, cwd) =>
    new Promise((resolve, reject) => {
        execFile(
            cmd,
            args,
            { cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } },
            (err, stdout, stderr) => {
                if (err) {
                    const e = err as NodeJS.ErrnoException & { stderr?: string };
                    e.stderr = String(stderr ?? '');
                    reject(e);
                } else resolve(String(stdout));
            }
        );
    });

const FIELDS = 'number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,isCrossRepository,mergeable,reviewDecision,statusCheckRollup';

/** A check run's or status context's state, folded to three. */
function checkState(c: Record<string, unknown>): HerdrPRChecks {
    // CheckRun: status + conclusion. StatusContext: state.
    if (typeof c.state === 'string' && !c.status) {
        if (c.state === 'SUCCESS') return 'success';
        if (c.state === 'PENDING' || c.state === 'EXPECTED') return 'pending';
        return 'failure';
    }
    if (c.status !== 'COMPLETED') return 'pending';
    switch (c.conclusion) {
        case 'SUCCESS':
        case 'NEUTRAL':
        case 'SKIPPED':
            return 'success';
        default:
            return 'failure';
    }
}

export function rollUpChecks(rollup: unknown): HerdrPRChecks | null {
    if (!Array.isArray(rollup) || rollup.length === 0) return null;
    const states = rollup.filter(c => c && typeof c === 'object').map(c => checkState(c as Record<string, unknown>));
    if (states.length === 0) return null;
    if (states.includes('failure')) return 'failure';
    if (states.includes('pending')) return 'pending';
    return 'success';
}

/** The commit a PR's branch stood at on GitHub, kept off the object the clients get. */
const heads = new WeakMap<HerdrPR, string>();

/** `gh pr view --json` for branch, or null when it isn't this repo's PR for branch. */
export function parsePR(json: string, branch: string): HerdrPR | null {
    let d: Record<string, unknown>;
    try {
        d = JSON.parse(json);
    } catch {
        return null;
    }
    if (!d || typeof d.number !== 'number' || typeof d.url !== 'string') return null;
    // gh matches a branch name against forks' heads too; only ours count.
    if (d.isCrossRepository === true || d.headRefName !== branch) return null;
    const state = d.state === 'MERGED' || d.state === 'CLOSED' ? d.state : 'OPEN';
    const pr: HerdrPR = {
        number: d.number,
        url: d.url,
        title: typeof d.title === 'string' ? d.title : '',
        state,
        draft: d.isDraft === true,
        branch,
        base: typeof d.baseRefName === 'string' ? d.baseRefName : '',
        checks: rollUpChecks(d.statusCheckRollup),
        mergeable: typeof d.mergeable === 'string' ? d.mergeable : 'UNKNOWN',
        review: typeof d.reviewDecision === 'string' && d.reviewDecision ? d.reviewDecision : null,
    };
    if (typeof d.headRefOid === 'string' && d.headRefOid) heads.set(pr, d.headRefOid);
    return pr;
}

interface Entry {
    at: number;
    pr: HerdrPR | null;
    pending?: Promise<HerdrPR | null>;
}

/** How long an answer stands: an open PR's checks move; the rest hardly. */
function ttlOf(pr: HerdrPR | null): number {
    if (!pr) return 120_000;
    if (pr.state !== 'OPEN') return 600_000;
    return pr.checks === 'pending' ? 30_000 : 60_000;
}

export class HerdrPRs {
    private cache = new Map<string, Entry>();
    /** gh missing or not signed in: no lookups for a while. */
    private ghDownUntil = 0;
    private running = 0;
    private waiting: (() => void)[] = [];

    constructor(
        private run: Run = defaultRun,
        private now: () => number = Date.now,
        private limit = 4
    ) {}

    /** The PR each pane's folder is on, by pane id; panes without one are left out. */
    async forPanes(panes: { pane: string; cwd: string }[]): Promise<Record<string, HerdrPR>> {
        const byCwd = new Map<string, string[]>();
        for (const p of panes) {
            if (!p.cwd) continue;
            const list = byCwd.get(p.cwd) ?? [];
            list.push(p.pane);
            byCwd.set(p.cwd, list);
        }
        const out: Record<string, HerdrPR> = {};
        await Promise.all(
            [...byCwd].map(async ([cwd, ids]) => {
                const pr = await this.forFolder(cwd).catch(() => null);
                if (pr) for (const id of ids) out[id] = pr;
            })
        );
        return out;
    }

    /** Forget what was known of cwd: after a merge, or a push the caller knows of. */
    forget(cwd: string): void {
        for (const k of [...this.cache.keys()]) if (k.startsWith(cwd + '\0')) this.cache.delete(k);
    }

    async forFolder(cwd: string): Promise<HerdrPR | null> {
        const pr = await this.lookupFolder(cwd);
        return pr && (await this.stillOn(cwd, pr)) ? pr : null;
    }

    /**
     * A merged or closed PR belongs to the folder only while it still stands
     * at the PR's last commit. A long-lived branch goes on after its PR is
     * merged (a main checkout kept on it): every agent in that folder wore
     * the old PR's number for weeks.
     */
    private async stillOn(cwd: string, pr: HerdrPR): Promise<boolean> {
        const head = heads.get(pr);
        if (pr.state === 'OPEN' || !head) return true;
        const at = await this.run('git', ['rev-parse', 'HEAD'], cwd).then(
            s => s.trim(),
            () => ''
        );
        return !at || at === head;
    }

    private async lookupFolder(cwd: string): Promise<HerdrPR | null> {
        const branch = await this.branchOf(cwd);
        if (!branch) return null;
        const key = cwd + '\0' + branch;
        const hit = this.cache.get(key);
        if (hit?.pending) return hit.pending;
        if (hit && this.now() - hit.at < ttlOf(hit.pr)) return hit.pr;
        if (this.now() < this.ghDownUntil) return hit?.pr ?? null;
        const pending = this.slot(() => this.lookup(cwd, branch)).then(
            pr => {
                this.cache.set(key, { at: this.now(), pr });
                return pr;
            },
            () => {
                // Keep the last answer through a passing failure (offline, rate limit).
                this.cache.set(key, { at: this.now(), pr: hit?.pr ?? null });
                return hit?.pr ?? null;
            }
        );
        this.cache.set(key, { at: hit?.at ?? 0, pr: hit?.pr ?? null, pending });
        return pending;
    }

    /** The branch checked out in cwd; null when detached, not a repo, or the default branch. */
    private async branchOf(cwd: string): Promise<string | null> {
        let branch: string;
        try {
            branch = (await this.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd)).trim();
        } catch {
            return null;
        }
        if (!branch || branch === 'HEAD') return null;
        const head = await this.run('git', ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], cwd).then(
            s => s.trim(),
            () => ''
        );
        const main = head.startsWith('origin/') ? head.slice('origin/'.length) : '';
        if (branch === main || (!main && (branch === 'main' || branch === 'master'))) return null;
        return branch;
    }

    private async lookup(cwd: string, branch: string): Promise<HerdrPR | null> {
        try {
            return parsePR(await this.run('gh', ['pr', 'view', branch, '--json', FIELDS], cwd), branch);
        } catch (err) {
            const e = err as NodeJS.ErrnoException & { stderr?: string };
            const said = `${e.stderr ?? ''} ${e.message ?? ''}`;
            if (e.code === 'ENOENT' || /gh auth login|not logged in|authentication/i.test(said)) {
                this.ghDownUntil = this.now() + 300_000;
                return null;
            }
            // Not a GitHub repo, or no PR for the branch: a plain "none".
            if (/no pull requests found|could not determine|not a git repository|none of the git remotes|no git remotes/i.test(said)) return null;
            throw err;
        }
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

    /**
     * Merges the PR cwd is on, if it is still number and open, the way the
     * repository allows (squash first, then a merge commit, then rebase).
     */
    async merge(cwd: string, number: number): Promise<{ ok: true } | { ok: false; error: string }> {
        this.forget(cwd);
        const pr = await this.forFolder(cwd);
        if (!pr || pr.number !== number) return { ok: false, error: `This folder is no longer on PR #${number}.` };
        if (pr.state !== 'OPEN') return { ok: false, error: `PR #${number} is already ${pr.state.toLowerCase()}.` };
        let method = '--squash';
        try {
            const repo = JSON.parse(await this.run('gh', ['repo', 'view', '--json', 'squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed'], cwd));
            if (repo.squashMergeAllowed === false) method = repo.mergeCommitAllowed !== false ? '--merge' : '--rebase';
        } catch {
            /* squash, the common default */
        }
        try {
            await this.run('gh', ['pr', 'merge', String(number), method], cwd);
        } catch (err) {
            const e = err as Error & { stderr?: string };
            return { ok: false, error: (e.stderr || e.message || 'gh pr merge failed').trim().split('\n').slice(-3).join('\n') };
        } finally {
            this.forget(cwd);
        }
        return { ok: true };
    }
}
