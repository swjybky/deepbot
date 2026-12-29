// Claude sessions for panes the herdr command line left unnamed.
//
// herdr learns a Claude pane's session from its Claude Code hook
// (`herdr integration install claude`). Without the hook, or with one that
// is out of date, the pane says it runs claude but names no session, and
// Alma's chat view stayed on "No conversation yet" while the terminal showed
// the talk (Discord: mamba). Claude Code itself writes
// `<config>/sessions/<pid>.json` with the session and folder it is in now
// (it follows /clear and /resume), so the Claude among the pane's foreground
// processes is its session; failing that, the live Claude in the pane's
// folder, when exactly one fits.
//
// The chat still said the agent had written nothing while the terminal showed
// a long reply (Discord: sunset3279): only ~/.claude was read, so a Claude
// run with its own CLAUDE_CONFIG_DIR was never found; folders were compared
// as strings, so a symlinked folder (/tmp and /private/tmp) never matched; two
// Claudes in one folder named neither; and a session Alma had named stayed
// named after a /clear moved the Claude on to another.

import fs from 'fs';
import os from 'os';
import path from 'path';

export interface UnnamedPane {
    pane_id: string;
    agent?: string | null;
    cwd?: string | null;
    foreground_cwd?: string | null;
    agent_session?: { value?: string } | null;
}

export interface LiveClaude {
    id: string;
    cwd: string;
    /** The Claude process that wrote the session file. */
    pid?: number;
}

function pidAlive(pid: number): boolean {
    if (!pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        // EPERM: it runs, as another user.
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * A folder as one string whatever the separators, a trailing slash or a
 * symlink on the way (macOS's /tmp is /private/tmp; Claude Code records the
 * real path), and on Windows whatever the case.
 */
export function samePath(p: string): string {
    if (!p) return '';
    let resolved = path.resolve(p);
    try {
        resolved = fs.realpathSync.native(resolved);
    } catch {
        // Not on this computer (or gone): compare it as written.
    }
    resolved = resolved.replace(/(?<=.)[\\/]+$/, '');
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * A Claude Code `sessions/<pid>.json`. Claude rewrites it in place, and a
 * shorter version can land over a longer one, leaving the longer one's last
 * bytes after the object (`…"status":"idle"}}`): it is read up to the end
 * of its object, not dropped, which lost the terminal its session.
 */
export function parseClaudeSessionFile(text: string): Record<string, unknown> | null {
    const object = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
    try {
        return object(JSON.parse(text));
    } catch {
        /* torn: read its first object */
    }
    const from = text.indexOf('{');
    if (from < 0) return null;
    let depth = 0;
    let quoted = false;
    for (let i = from; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '\\') i++;
            else if (ch === '"') quoted = false;
        } else if (ch === '"') quoted = true;
        else if (ch === '{' || ch === '[') depth++;
        else if ((ch === '}' || ch === ']') && --depth === 0) {
            try {
                return object(JSON.parse(text.slice(from, i + 1)));
            } catch {
                return null;
            }
        }
    }
    return null;
}

/** The folders Claude Code may keep its state in: CLAUDE_CONFIG_DIR, ~/.claude, and `extra` (those of running Claudes). */
export function claudeConfigDirs(home = os.homedir(), extra: string[] = [], envDir: string | undefined = process.env.CLAUDE_CONFIG_DIR): string[] {
    return [...new Set([envDir, path.join(home, '.claude'), ...extra].filter((d): d is string => !!d))];
}

/** The Claude Code sessions running now, from the files each one keeps in `<config>/sessions`. */
export function liveClaudeSessions(configDirs: string[], alive: (pid: number) => boolean = pidAlive): LiveClaude[] {
    const out: LiveClaude[] = [];
    const seen = new Set<number>();
    for (const config of configDirs) {
        const dir = path.join(config, 'sessions');
        let names: string[];
        try {
            names = fs.readdirSync(dir).filter(n => /^\d+\.json$/.test(n));
        } catch {
            continue;
        }
        for (const name of names) {
            const pid = Number(name.slice(0, -5));
            if (seen.has(pid) || !alive(pid)) continue;
            try {
                const j = parseClaudeSessionFile(fs.readFileSync(path.join(dir, name), 'utf8')) as { sessionId?: unknown; cwd?: unknown } | null;
                if (!j || typeof j.sessionId !== 'string' || !/^[\w-]{8,}$/.test(j.sessionId) || typeof j.cwd !== 'string') continue;
                seen.add(pid);
                out.push({ id: j.sessionId, cwd: samePath(j.cwd), pid });
            } catch {
                /* being rewritten */
            }
        }
    }
    return out;
}

/**
 * Claude panes without a session, each with the one live Claude in its folder
 * that no other pane has. A folder with two candidates, or a candidate two
 * unnamed panes could claim, names nothing: a wrong chat is worse than none.
 */
export function claudeSessionsByFolder(panes: UnnamedPane[], live: LiveClaude[]): { paneId: string; sessionId: string }[] {
    const claimed = new Set(panes.map(p => p.agent_session?.value).filter(Boolean));
    const free = live.filter(s => !claimed.has(s.id));
    const missing = panes.filter(p => p.agent === 'claude' && !p.agent_session?.value);
    const fits = new Map(missing.map(p => [p.pane_id, free.filter(s => samePath(s.cwd) === samePath(p.foreground_cwd || p.cwd || ''))] as const));
    const out: { paneId: string; sessionId: string }[] = [];
    for (const [paneId, list] of fits) {
        if (list.length !== 1) continue;
        const id = list[0].id;
        if ([...fits].some(([other, l]) => other !== paneId && l.some(s => s.id === id))) continue;
        out.push({ paneId, sessionId: id });
    }
    return out;
}

/** The live Claude among a pane's foreground processes: certain, however many share its folder. */
export function claudeSessionByPids(pids: number[], live: LiveClaude[]): string | null {
    for (const pid of pids) {
        const s = live.find(l => l.pid === pid);
        if (s) return s.id;
    }
    return null;
}

/**
 * herdr's `pane.report_agent_session` for a Claude pane's session. herdr hears
 * Claude's lifecycle (`herdr:claude`), so it lets a report replace the
 * session a pane has only with one of Claude's own session_start reasons
 * ("resume", "clear" or "compact"). Without one herdr answered ok and kept
 * the old session, so after a /clear or /resume the chat stayed on the old
 * talk while the terminal went on with the new one (Discord: jplay0647).
 * "resume" is what Alma names: a session that already began, taken up by the
 * pane; herdr takes it for a first name too.
 */
export function claudeSessionReport(paneId: string, sessionId: string, now = Date.now()) {
    return { pane_id: paneId, source: 'herdr:claude', agent: 'claude', seq: now * 1_000_000, agent_session_id: sessionId, session_start_source: 'resume' };
}

export interface ClaudeSessionFinderDeps {
    /** The folders Claude keeps its state in (see claudeConfigDirs). */
    configDirs(): Promise<string[]>;
    /** The pids of the processes in a pane's foreground (herdr's `pane.process_info`). */
    paneProcesses(paneId: string): Promise<number[]>;
    /** When Claude last wrote the session's transcript (ms), or null when it has written none. */
    transcriptWritten(sessionId: string, cwd: string | undefined, configDirs: string[]): number | null;
    alive?: (pid: number) => boolean;
    now?: () => number;
}

/** How often a pane whose named session has no transcript is looked at again. */
const RECHECK_MS = 15_000;

/**
 * Names, and keeps named, the sessions of the herdr command line's Claude
 * panes that herdr's hook didn't: unnamed panes, panes Alma named (a /clear
 * moves Claude to another session, and only the hook would say), and panes
 * whose named session no running Claude is in while the pane's Claude writes
 * another one.
 *
 * That last kind kept the chat on an old turn while the terminal went on
 * (Discord: jplay0647): a session Alma named before it restarted (an update)
 * looked like the hook's after it, and a session with a transcript was taken
 * for the hook's word for good, so the pane never followed its Claude on
 * through a /clear or /resume. A session no Claude is in has been left; the
 * pane's Claude moves the pane on when its own session was written since.
 */
export class ClaudeSessionFinder {
    /** The session Alma last said each pane is in. */
    private named = new Map<string, string>();
    private checkedAt = new Map<string, number>();

    constructor(private readonly deps: ClaudeSessionFinderDeps) {}

    /** Whether a pane is worth a look now. */
    private candidate(p: UnnamedPane, dirs: string[], live: LiveClaude[], now: number): boolean {
        const value = p.agent_session?.value;
        if (!value || this.named.get(p.pane_id) === value) return true;
        const at = this.checkedAt.get(p.pane_id) ?? 0;
        if (now - at < RECHECK_MS) return false;
        this.checkedAt.set(p.pane_id, now);
        // A session some Claude is in, with its transcript, is herdr's word.
        return !live.some(s => s.id === value) || this.written(value, p, dirs) === null;
    }

    private written(sessionId: string, p: UnnamedPane, dirs: string[]): number | null {
        return this.deps.transcriptWritten(sessionId, p.foreground_cwd || p.cwd || undefined, dirs);
    }

    async find(allPanes: UnnamedPane[]): Promise<{ paneId: string; sessionId: string }[]> {
        const now = (this.deps.now ?? Date.now)();
        const panes = allPanes.filter(p => p.agent === 'claude');
        const ids = new Set(panes.map(p => p.pane_id));
        for (const id of [...this.named.keys()]) if (!ids.has(id)) this.named.delete(id);
        for (const id of [...this.checkedAt.keys()]) if (!ids.has(id)) this.checkedAt.delete(id);
        if (panes.length === 0) return [];
        const dirs = await this.deps.configDirs();
        const live = liveClaudeSessions(dirs, this.deps.alive);
        if (live.length === 0) return [];
        const candidates = panes.filter(p => this.candidate(p, dirs, live, now));
        if (candidates.length === 0) return [];

        const out: { paneId: string; sessionId: string }[] = [];
        const give = (paneId: string, sessionId: string) => {
            this.named.set(paneId, sessionId);
            out.push({ paneId, sessionId });
        };
        // By process: certain.
        const byPid = new Map<string, string>();
        await Promise.all(
            candidates.map(async p => {
                const pids = await this.deps.paneProcesses(p.pane_id).catch(() => [] as number[]);
                const id = claudeSessionByPids(pids, live);
                if (id) byPid.set(p.pane_id, id);
            })
        );
        for (const p of candidates) {
            const id = byPid.get(p.pane_id);
            const value = p.agent_session?.value;
            if (!id || id === value) continue;
            if (value && this.named.get(p.pane_id) !== value) {
                // Not Alma's own naming: moved on only to a session written
                // since, never back to one the pane's Claude left.
                const was = this.written(value, p, dirs);
                const is = this.written(id, p, dirs);
                if (was !== null && (is === null || is < was)) continue;
            }
            give(p.pane_id, id);
        }
        // By folder: a guess, so only for panes with no session at all, and
        // only where the session can't be anyone else's.
        const view = panes.map(p => {
            const id = byPid.get(p.pane_id);
            return id ? { ...p, agent_session: { value: id } } : p;
        });
        for (const f of claudeSessionsByFolder(view, live)) {
            if (this.named.get(f.paneId) !== f.sessionId) give(f.paneId, f.sessionId);
        }
        return out;
    }
}

// After /fork, or once Claude Code's agents view has been opened, the pane
// shows a background "job" (Discord: oreoft). `sessions/<pid>.json` still
// names the session the Claude started with, plus `parkedJobId`: the job its
// own talk moved to, which goes on in that job's transcript. A fork opened
// from the agents view shows in the same pane and writes its own. Which job is
// on screen is told only by the name on the composer's top border.

/** A background job of Claude Code's, from `<config>/jobs/<short>/state.json`. */
export interface ClaudeJob {
    short: string;
    sessionId: string;
    name: string | null;
    cwd: string | null;
    updatedAt: number;
}

const JOB_SESSION = /^[\w-]{8,}$/;

/** The jobs in a Claude config folder. */
export function claudeJobs(configDir: string): ClaudeJob[] {
    let names: string[];
    try {
        names = fs.readdirSync(path.join(configDir, 'jobs'));
    } catch {
        return [];
    }
    const out: ClaudeJob[] = [];
    for (const short of names) {
        try {
            const j = JSON.parse(fs.readFileSync(path.join(configDir, 'jobs', short, 'state.json'), 'utf8')) as Record<string, unknown>;
            if (typeof j.sessionId !== 'string' || !JOB_SESSION.test(j.sessionId)) continue;
            const updated = typeof j.updatedAt === 'string' ? Date.parse(j.updatedAt) : typeof j.updatedAt === 'number' ? j.updatedAt : 0;
            out.push({
                short,
                sessionId: j.sessionId,
                name: typeof j.name === 'string' ? j.name : null,
                cwd: typeof j.cwd === 'string' ? j.cwd : null,
                updatedAt: Number.isFinite(updated) ? updated : 0,
            });
        } catch {
            /* not a job, or being rewritten */
        }
    }
    return out;
}

/**
 * The name on the composer's top border (`──── Greeting ⑂ ─`), the last such
 * line on screen; null when none. A long name is cut with "…" and loses the
 * border's leading rule, or wraps onto a second line (X: liukaybee); both are
 * read off the border right above the prompt (`❯`).
 */
export function claudeBorderTitle(screen: string): string | null {
    let title: string | null = null;
    const lines = screen.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = line.match(/^\s*─{3,} (.+?) ─{1,3}\s*$/);
        const name = m?.[1].trim();
        if (name && !name.includes('─')) {
            title = name;
            continue;
        }
        // The rule's end, with the prompt under it: the name began here, or
        // on the line before when it wrapped.
        const end = line.match(/^(.*?) ─{1,3}\s*$/);
        if (!end || !/^\s*❯/.test(lines[i + 1] ?? '')) continue;
        let body = end[1];
        const prev = (lines[i - 1] ?? '').match(/^\s*─{3,} (.+?)\s*$/);
        if (prev && !/─\s*$/.test(prev[1])) body = prev[1] + ' ' + body;
        body = body.replace(/^\s*─{3,} /, '').trim();
        if (body && !body.includes('─')) title = body;
    }
    return title;
}

/** A name to compare: what a terminal pads between wide characters or wraps over is not part of it. */
const nameKey = (s: string) => s.replace(/\s+/g, '');

/** Whether a job named `name` is the one the border shows as `title` (cut with "…" when long). */
function namesJob(name: string | null, title: string): boolean {
    if (!name) return false;
    const n = nameKey(name);
    const t = nameKey(title);
    if (n === t) return true;
    return t.endsWith('…') && t.length > 1 && n.startsWith(t.slice(0, -1));
}

/**
 * The session on screen in a Claude whose session file names `sessionId` and
 * `parkedJobId`: the job the border names, in the Claude's folder (its own
 * parked job first, then the newest); without a name or a match, the parked
 * job when `hasTranscript` finds its transcript; else `sessionId`.
 */
export function claudeShownSession(
    file: { sessionId: string; cwd: string | null; parkedJobId?: string | null },
    jobs: ClaudeJob[],
    title: string | null,
    hasTranscript: (sessionId: string) => boolean
): string {
    if (!file.parkedJobId) return file.sessionId;
    const parked = jobs.find(j => j.short === file.parkedJobId) ?? null;
    if (title) {
        const here = file.cwd ? samePath(file.cwd) : null;
        const near = jobs.filter(j => !here || !j.cwd || samePath(j.cwd) === here);
        const exact = near.filter(j => !!j.name && nameKey(j.name) === nameKey(title));
        const named = exact.length ? exact : near.filter(j => namesJob(j.name, title));
        const pick = parked && named.includes(parked) ? parked : named.sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (pick) return pick.sessionId;
    }
    if (parked && hasTranscript(parked.sessionId)) return parked.sessionId;
    return file.sessionId;
}
