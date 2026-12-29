// POST /api/workspaces/resolve-path: the workspace a folder on this
// computer belongs to, for a dock that is opened on a folder rather than a
// thread (a herdr chat's pane cwd on the native desktop).
//
// The folder's git top level is the workspace — a chat in a worktree
// (~/dev/wt/x) gets that worktree, not the repository it was cut from —
// or the folder itself outside git. A local row already at that path is
// returned as it is (a project, a hidden row, a worktree, an archived
// project); with none, a hidden row is made: not temporary, since deleting
// a temporary workspace removes its folder from disk, and not in the
// project list, which a chat opening its dock must not change.
//
// A folder that is not on this computer may still be one Alma reaches: a
// pane working in WSL or on an SSH computer reports a POSIX path
// (/home/u/proj) that a Windows host has no folder for. The remote
// workspace the user added for that computer (Add folder → SSH) is then
// the dock's workspace, so Files, Commit and Terminal go over ssh as they
// do in a chat; failing that, on Windows, the same path inside a WSL
// distro (\\wsl.localhost\<distro>\home\u\proj) is a local folder.

import path from 'path';

export interface ResolvePathRow {
    id: string;
    path: string;
    remoteHostId?: string | null;
    showInList?: boolean | null;
    archivedAt?: string | null;
}

export interface ResolvePathDeps<W extends ResolvePathRow> {
    isDirectory(p: string): boolean;
    // `git rev-parse --show-cdup`: the way up to the top level ("" at it,
    // null outside git). Not --show-toplevel, which resolves symlinks, so a
    // chat in ~/dev/x would get /Volumes/…/dev/x and miss its project row.
    gitCdup(p: string): Promise<string | null>;
    byPath(p: string): W | undefined; // local rows only
    create(data: { path: string; name: string; isTemporary: boolean; showInList: boolean }): W;
    // The workspaces on other computers (remoteHostId set), archived or not.
    remoteRows?(): W[];
    // Windows: the folders a POSIX path is inside the WSL distros, the
    // default distro's first.
    wslDirs?(posixPath: string): string[];
}

export class ResolvePathError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

// winLongPath drops Windows' extended-length prefix: a process's folder can
// be read back as \\?\UNC\wsl.localhost\… or \\?\C:\…, the same folder as
// \\wsl.localhost\… and C:\….
export function winLongPath(p: string): string {
    if (/^\\\\\?\\UNC\\/i.test(p)) return '\\\\' + p.slice(8);
    if (/^\\\\\?\\[A-Za-z]:/.test(p)) return p.slice(4);
    return p;
}

// posixFolder is raw as a POSIX folder ("/home/u/proj"), null when it is
// not one (a drive or UNC path, or relative).
export function posixFolder(raw: string): string | null {
    const p = raw.trim();
    if (!p.startsWith('/') || p.startsWith('//')) return null;
    const out = path.posix.normalize(p);
    return out.length > 1 && out.endsWith('/') ? out.slice(0, -1) : out;
}

// remoteRowFor is the remote workspace a POSIX folder is in: the one at it,
// else the deepest one containing it; null with none or two at one depth on
// different computers (which computer the pane is on can't be told).
export function remoteRowFor<W extends ResolvePathRow>(dir: string, rows: W[]): W | null {
    let best: W[] = [];
    let depth = -1;
    for (const r of rows) {
        if (!r.remoteHostId || !r.path) continue;
        const root = posixFolder(r.path);
        if (!root) continue;
        const inside = dir === root || dir.startsWith(root === '/' ? '/' : root + '/');
        if (!inside) continue;
        if (root.length > depth) {
            best = [r];
            depth = root.length;
        } else if (root.length === depth) best.push(r);
    }
    if (best.length === 0) return null;
    const live = best.filter(r => !r.archivedAt);
    const pick = live.length > 0 ? live : best;
    return new Set(pick.map(r => r.remoteHostId)).size === 1 ? pick[0] : null;
}

export function cleanResolvePath(raw: unknown): string {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) {
        throw new ResolvePathError(400, 'path is required');
    }
    const p = winLongPath(raw.trim());
    if (!path.isAbsolute(p)) throw new ResolvePathError(400, 'path must be absolute');
    const out = path.resolve(p);
    return out.length > 1 && /[\\/]$/.test(out) && !/^[A-Za-z]:[\\/]$/.test(out) ? out.slice(0, -1) : out;
}

export async function resolveWorkspaceForPath<W extends ResolvePathRow>(raw: unknown, deps: ResolvePathDeps<W>): Promise<W> {
    let dir = cleanResolvePath(raw);
    if (!deps.isDirectory(dir)) {
        const posix = posixFolder(raw as string);
        const remote = posix && deps.remoteRows ? remoteRowFor(posix, deps.remoteRows()) : null;
        if (remote) return remote;
        const wsl = posix && deps.wslDirs ? deps.wslDirs(posix).find(d => deps.isDirectory(d)) : undefined;
        if (!wsl) throw new ResolvePathError(404, 'Folder not found');
        dir = wsl;
    }
    let root = dir;
    const up = await deps.gitCdup(dir).catch(() => null);
    if (up != null && up.trim() !== '') root = path.resolve(dir, up.trim());
    const existing = deps.byPath(root);
    if (existing) return existing;
    return deps.create({ path: root, name: path.basename(root) || root, isTemporary: false, showInList: false });
}

// terminalCwdWithin is where a terminal of the workspace at root starts:
// `cwd` when it is root or a folder inside it (a herdr chat's pane may run
// in a subfolder of its repository), else root.
export function terminalCwdWithin(root: string, raw: unknown, isDirectory: (p: string) => boolean): string {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0') || !path.isAbsolute(raw.trim())) return root;
    const p = path.resolve(raw.trim());
    const rel = path.relative(path.resolve(root), p);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return root;
    return isDirectory(p) ? p : root;
}

// parseWslList reads `wsl.exe -l -v` (UTF-16LE, a header line, the default
// distro starred) into the distro names, the default's first.
export function parseWslList(out: Buffer): string[] {
    let s = out.includes(0) ? out.toString('utf16le') : out.toString('utf8');
    s = s.replace(/^﻿/, '');
    const def: string[] = [];
    const rest: string[] = [];
    let header = true;
    for (const raw of s.replace(/\r/g, '').split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        if (header) {
            header = false;
            continue;
        }
        const star = line.startsWith('*');
        const f = line.replace(/^\*/, '').trim().split(/\s+/);
        if (f.length < 3) continue;
        (star ? def : rest).push(f[0]);
    }
    return [...def, ...rest];
}

// wslUncDirs is where a POSIX folder is in each distro, as Windows names it.
export function wslUncDirs(posix: string, distros: string[]): string[] {
    const tail = posix.replace(/^\//, '').replace(/\//g, '\\');
    return distros.flatMap(d => [`\\\\wsl.localhost\\${d}\\${tail}`, `\\\\wsl$\\${d}\\${tail}`]);
}

// isWslUnc: p is a folder inside a WSL distro.
export function isWslUnc(p: string): boolean {
    return /^[\\/]{2}(wsl\.localhost|wsl\$)[\\/]/i.test(p);
}

// wslGitEnv is the environment for a git command in cwd: Git for Windows
// sees a WSL distro's files owned by someone else and refuses the
// repository ("dubious ownership") until it is a safe.directory. Given on
// the command's own config (GIT_CONFIG_*), so the user's config stays as it is.
export function wslGitEnv<E extends Record<string, string | undefined>>(cwd: string, env: E): E {
    if (!isWslUnc(cwd)) return env;
    const n = Number.parseInt(env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
    return { ...env, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: 'safe.directory', [`GIT_CONFIG_VALUE_${n}`]: '*' };
}
