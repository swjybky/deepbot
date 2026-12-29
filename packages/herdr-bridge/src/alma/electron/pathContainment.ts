/**
 * Path containment: "does this path stay inside that directory?"
 *
 * The bug this replaces is `resolved.startsWith(path.resolve(root))`. A plain
 * string prefix reads `/ws-evil/x` as inside `/ws`, so a request for
 * `../ws-evil/x` passed every check and wrote, renamed or deleted outside the
 * root. Containment is decided on `path.relative()` instead, which only
 * answers without a leading `..` when the target really is under the root.
 *
 * Lexical checks (`isPathWithin`, `joinWithin`) are enough when the root is a
 * directory the app manages. Where the tree under the root comes from someone
 * else (a git checkout can carry a symlink pointing anywhere), use
 * `realPathWithin`, which follows symlinks on the part of the path that exists.
 */
import fs from 'fs';
import path from 'path';

/**
 * True when `target` is `root` itself or lies under it. Both are resolved
 * first; `target` may be relative (to the cwd, like `path.resolve`).
 * `p` picks the path flavour — pass `path.posix` for remote workspaces.
 */
export function isPathWithin(root: string, target: string, p: typeof path = path): boolean {
    if (!root || !target) return false;
    const rel = p.relative(p.resolve(root), p.resolve(target));
    if (rel === '') return true;
    if (p.isAbsolute(rel)) return false; // another drive on Windows
    return rel !== '..' && !rel.startsWith('..' + p.sep);
}

/**
 * `path.join(root, ...segments)` resolved, or null when the result leaves
 * `root`. Keeps join semantics (an absolute segment is folded under the root,
 * as the workspace file routes have always done) and adds the containment
 * check those routes were missing.
 */
export function joinWithin(root: string, segments: string | string[], p: typeof path = path): string | null {
    const parts = Array.isArray(segments) ? segments : [segments];
    if (!root || parts.some(s => typeof s !== 'string' || s.includes('\0'))) return null;
    const full = p.resolve(p.join(root, ...parts));
    return isPathWithin(root, full, p) ? full : null;
}

/**
 * Absolute path of the client-supplied `rel` inside a workspace, or null when
 * it would leave the workspace. A remote workspace always uses POSIX rules.
 * `allowRoot` lets the workspace folder itself through; operations that would
 * rename, copy, move or delete the whole workspace leave it off.
 */
export function resolveWorkspaceEntry(workspacePath: string, remote: boolean, rel: unknown, allowRoot = false): string | null {
    if (typeof rel !== 'string' || !rel) return null;
    const p = remote ? path.posix : path;
    const full = joinWithin(workspacePath, rel, p);
    if (full === null) return null;
    if (!allowRoot && full === p.resolve(workspacePath)) return null;
    return full;
}

/**
 * Real path of `target` with symlinks followed on its longest existing
 * prefix; the part that does not exist yet is appended lexically. Lets a
 * check see where a write to a path that is about to be created would land.
 */
export function realPathLenient(target: string): string {
    let existing = path.resolve(target);
    const rest: string[] = [];
    for (;;) {
        try {
            const real = fs.realpathSync.native(existing);
            return rest.length ? path.join(real, ...rest.reverse()) : real;
        } catch {
            const parent = path.dirname(existing);
            if (parent === existing) return path.resolve(target);
            rest.push(path.basename(existing));
            existing = parent;
        }
    }
}

/**
 * Symlink-aware containment: `target` (resolved against `root` when
 * relative) must stay inside `root` both lexically and after following
 * symlinks. Returns the lexical absolute path to operate on, or null.
 */
export function realPathWithin(root: string, target: string): string | null {
    if (!root || !target || target.includes('\0')) return null;
    const full = path.resolve(root, target);
    if (!isPathWithin(root, full)) return null;
    return isPathWithin(realPathLenient(root), realPathLenient(full)) ? full : null;
}

/**
 * True for a single, ordinary path component: non-empty, not `.`/`..`, and
 * free of separators (either flavour) and NUL. Use it for ids and names that
 * become one file or directory name, such as a model id or a person's name.
 */
export function isSafePathSegment(name: unknown): name is string {
    return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[\\/\0]/.test(name);
}

/**
 * The first of rel, "name 2.ext", "name 3.ext"… (in rel's folder) that
 * exists() says is free: Finder's rule for a dropped file that would land
 * on one already there. A folder or a dotfile keeps its whole name.
 */
export async function freeUploadName(rel: string, exists: (rel: string) => Promise<boolean>): Promise<string> {
    if (!(await exists(rel))) return rel;
    const slash = rel.lastIndexOf('/');
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
    const base = rel.slice(slash + 1);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    for (let n = 2; n < 1000; n++) {
        const cand = `${dir}${stem} ${n}${ext}`;
        if (!(await exists(cand))) return cand;
    }
    throw new Error(`No free name for ${rel}`);
}
