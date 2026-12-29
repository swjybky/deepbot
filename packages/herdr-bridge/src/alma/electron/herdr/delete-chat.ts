import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

/**
 * Deleting a chat's own session record (Delete… in a chat's menu, with
 * "Also delete the session" ticked; Discord: flydreamu2, #898): the files
 * the agent CLI keeps for that one session, found by its exact id, so it
 * can't be resumed afterwards. Only Claude Code, Antigravity (agy) and pi
 * (omp) — never Codex, whose ~/.codex/sessions also holds what other tools
 * read. Nothing outside the agent's own folders is touched, and nothing is
 * matched by prefix or pattern beyond the id.
 */

export type SessionRecordAgent = 'claude' | 'agy' | 'pi' | 'omp';

export function hasSessionRecord(agent: string | null | undefined): agent is SessionRecordAgent {
    return agent === 'claude' || agent === 'agy' || agent === 'pi' || agent === 'omp';
}

/** A session id safe to put in a path: letters, digits, '-', '_' and '.', never '..'. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{5,127}$/;

export function safeSessionId(id: string): boolean {
    return SAFE_ID.test(id) && !id.includes('..');
}

export interface SessionRecordPlaces {
    /** Claude Code's state folders (claudeConfigDirs). */
    claude: string[];
    /** agy's app data folders (agyDataDirs). */
    agy: string[];
    home: string;
}

function within(root: string, p: string): boolean {
    const rel = path.relative(root, p);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function entries(dir: string): fs.Dirent[] {
    try {
        return fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return [];
    }
}

/** The files and folders that hold this session, by the agent's own layout. */
export function sessionRecordPaths(agent: SessionRecordAgent, session: string, places: SessionRecordPlaces): string[] {
    const out: string[] = [];
    const add = (p: string) => {
        if (fs.existsSync(p) && !out.includes(p)) out.push(p);
    };
    if (agent === 'pi' || agent === 'omp') {
        const roots = [path.join(places.home, '.pi', 'agent', 'sessions'), path.join(places.home, '.omp', 'agent', 'sessions')];
        if (path.isAbsolute(session)) {
            // A session file: only one under pi's own sessions folders.
            const file = path.resolve(session);
            if (file.endsWith('.jsonl') && roots.some(r => within(r, file))) add(file);
            return out;
        }
        if (!safeSessionId(session)) return out;
        for (const root of roots)
            for (const d of entries(root))
                if (d.isDirectory())
                    for (const f of entries(path.join(root, d.name)))
                        if (f.isFile() && (f.name === `${session}.jsonl` || f.name.endsWith(`_${session}.jsonl`))) add(path.join(root, d.name, f.name));
        return out;
    }
    if (!safeSessionId(session)) return out;
    if (agent === 'claude') {
        for (const dir of places.claude) {
            const projects = path.join(dir, 'projects');
            for (const d of entries(projects)) {
                if (!d.isDirectory()) continue;
                add(path.join(projects, d.name, `${session}.jsonl`));
                // Its subagents' transcripts and big tool results.
                add(path.join(projects, d.name, session));
            }
            add(path.join(dir, 'file-history', session));
            add(path.join(dir, 'session-env', session));
            for (const f of entries(path.join(dir, 'todos'))) if (f.isFile() && f.name.startsWith(`${session}-agent-`) && f.name.endsWith('.json')) add(path.join(dir, 'todos', f.name));
        }
        return out;
    }
    for (const dir of places.agy) {
        for (const ext of ['.db', '.db-wal', '.db-shm', '.pb']) add(path.join(dir, 'conversations', session + ext));
        add(path.join(dir, 'implicit', `${session}.pb`));
        add(path.join(dir, 'brain', session));
        add(path.join(dir, 'annotations', `${session}.pbtxt`));
    }
    return out;
}

/** Takes the session out of agy's index, so its own list doesn't offer it any more. */
function forgetAgyIndex(dirs: string[], session: string): void {
    for (const dir of dirs) {
        const file = path.join(dir, 'conversation_summaries.db');
        if (!fs.existsSync(file)) continue;
        try {
            const db = new Database(file, { fileMustExist: true, timeout: 2_000 });
            try {
                db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(session);
                try {
                    db.prepare('DELETE FROM conversation_parents WHERE conversation_id = ?').run(session);
                } catch {
                    /* an older agy without the table */
                }
            } finally {
                db.close();
            }
        } catch (err) {
            console.warn(`[herdr] couldn't take ${session} out of agy's index: ${err instanceof Error ? err.message : err}`);
        }
    }
}

/** Deletes the session's record; returns what was removed. */
export function deleteSessionRecord(agent: SessionRecordAgent, session: string, places: SessionRecordPlaces): string[] {
    const paths = sessionRecordPaths(agent, session, places);
    const removed: string[] = [];
    for (const p of paths) {
        try {
            fs.rmSync(p, { recursive: true, force: true });
            removed.push(p);
        } catch (err) {
            console.warn(`[herdr] couldn't delete ${p}: ${err instanceof Error ? err.message : err}`);
        }
    }
    if (agent === 'agy' && safeSessionId(session)) forgetAgyIndex(places.agy, session);
    return removed;
}
