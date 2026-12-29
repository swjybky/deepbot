// An agent's folder, read-only from the phone: the pane's working directory
// as herdr reports it, never a path the phone names. Links are followed
// before the check, so one pointing out of the folder leads nowhere.

import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseWslList, wslUncDirs } from '../workspaceResolvePath';

/**
 * The real path of `rel` inside `root`, or null when it is not there or
 * lies outside it (`..`, an absolute path, a link that leads out).
 */
export function paneFilePath(root: string, rel: string): string | null {
    let realRoot: string;
    let real: string;
    try {
        realRoot = fs.realpathSync(root);
        real = fs.realpathSync(path.resolve(realRoot, rel.replace(/^\/+/, '')));
    } catch {
        return null;
    }
    if (real === realRoot) return real;
    return real.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep) ? real : null;
}

export interface FolderListing {
    /** The folder listed, absolute. */
    path: string;
    /** Its parent; null at the top of the disk. */
    parent: string | null;
    home: string;
    /** Its subfolders' names, sorted; hidden ones only when asked for. */
    dirs: string[];
    /**
     * Windows only: the drives there are (`C:\`, `D:\`), so a picker can go
     * up from the top of one disk to another (Discord: tangcuyu).
     */
    drives?: string[];
}

type PathModule = typeof path.posix;

/**
 * The folder a typed path names, absolute: empty or `~` is home, `~/…` (or
 * `~\…`) is under it; on Windows a drive alone (`D:`) is its top and either
 * slash will do (`C:/work`, `C:\work`). null for a path that is not absolute.
 */
export function folderFromInput(dir: string, home: string, p: PathModule = path): string | null {
    let d = dir.trim();
    if (d === '' || d === '~') d = home;
    else if (d.startsWith('~/') || d.startsWith('~\\')) d = p.join(home, d.slice(2));
    // "D:" alone is the folder last used on D:, which only a shell has; the top of D: is meant.
    else if (p.sep === '\\' && /^[A-Za-z]:$/.test(d)) d += '\\';
    if (!p.isAbsolute(d)) return null;
    return p.resolve(d);
}

/**
 * The folder another device typed for a new workspace or tab, as this
 * computer names it: `~/app` under home, and on Windows `D:` or `D:/work`
 * as `D:\` and `D:\work`. herdr-core takes a cwd as it is, so `~` was a folder
 * named `~` and `D:` the last folder used on D: (Discord: tangcuyu). A cwd
 * that is not a path this computer can take is passed on unchanged.
 */
export function withTypedFolder(
    method: string,
    params: unknown,
    home = os.homedir(),
    pathMod: PathModule = path,
    wsl: ((posix: string) => string | null) | undefined = process.platform === 'win32' ? wslFolderHere : undefined
): unknown {
    if (method !== 'workspace.create' && method !== 'tab.create') return params;
    const p = params as { cwd?: unknown } | null | undefined;
    if (!p || typeof p.cwd !== 'string' || !p.cwd.trim()) return params;
    // A folder inside WSL (/home/u/app) on Windows, which would otherwise
    // be read as C:\home\u\app (Discord: -。-).
    const inWsl = pathMod.sep === '\\' && wsl ? wsl(p.cwd.trim()) : null;
    if (inWsl) return { ...p, cwd: inWsl };
    const cwd = folderFromInput(p.cwd, home, pathMod);
    return cwd === null ? params : { ...p, cwd };
}

/**
 * Windows: a folder inside WSL as Windows names it. A pane working in WSL
 * reports its folder the Linux way (/home/u/app), which is no folder on
 * Windows, so herdr could neither start a shell there nor hand a chat in it
 * over (Discord: -。-). The first distro that has it, the default first:
 * \\wsl.localhost\<distro>\home\u\app. null for a path that is not a
 * Linux one or that no distro has.
 */
export function wslHostFolder(posix: string, distros: string[], isDir: (p: string) => boolean): string | null {
    if (!/^\/(?![\\/])/.test(posix)) return null;
    const tail = posix.length > 1 ? posix.replace(/\/+$/, '') : posix;
    for (const d of wslUncDirs(tail, distros)) if (isDir(d)) return d;
    return null;
}

/**
 * Windows: which distro a WSL folder as Windows names it is in, and the
 * folder there: \\wsl.localhost\Ubuntu\home\u\app is /home/u/app in
 * Ubuntu. null for any other path.
 */
export function wslGuestFolder(p: string): { distro: string; posix: string } | null {
    const m = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i.exec(p);
    if (!m) return null;
    return { distro: m[1], posix: '/' + (m[2] ?? '').split(/[\\/]+/).filter(Boolean).join('/') };
}

let distrosSeen: { at: number; names: string[] } | null = null;
let distrosRefreshing = false;

/** This Windows computer's WSL distros, the default first; refreshes async past a minute. */
function wslDistros(): string[] {
    const now = Date.now();
    if (!distrosSeen) {
        let names: string[] = [];
        try {
            names = parseWslList(execFileSync('wsl.exe', ['-l', '-v'], { timeout: 5000, windowsHide: true }));
        } catch {
            // wsl.exe unavailable
        }
        distrosSeen = { at: now, names };
    } else if (now - distrosSeen.at > 60_000 && !distrosRefreshing) {
        distrosRefreshing = true;
        execFile('wsl.exe', ['-l', '-v'], { timeout: 5000, windowsHide: true, encoding: 'buffer' }, (err, stdout) => {
            distrosRefreshing = false;
            if (!err && stdout) {
                try {
                    distrosSeen = { at: Date.now(), names: parseWslList(stdout) };
                    return;
                } catch {
                    // ignore malformed wsl.exe output
                }
            }
            if (distrosSeen) distrosSeen = { at: Date.now(), names: distrosSeen.names };
        });
    }
    return distrosSeen.names;
}

const isDirHere = (p: string) => {
    try {
        return fs.statSync(p).isDirectory();
    } catch {
        return false;
    }
};

/** wslHostFolder on this computer (Windows only). */
export function wslFolderHere(posix: string): string | null {
    if (process.platform !== 'win32' || !/^\/(?![\\/])/.test(posix)) return null;
    const names = wslDistros();
    return names.length ? wslHostFolder(posix, names, isDirHere) : null;
}

/** Windows' folders at the top of a disk that Explorer hides. */
const WINDOWS_HIDDEN = /^(\$|System Volume Information$|Config\.Msi$)/i;

let drivesSeen: { at: number; drives: Promise<string[]> } | null = null;

/**
 * The drives on this Windows computer, as `C:\`. A drive that does not
 * answer within a second (a network drive that is away) is left out;
 * the answer is kept for a little while (not when a probe is given, as
 * tests do).
 */
export function windowsDrives(probe?: (root: string) => Promise<unknown>): Promise<string[]> {
    if (!probe && drivesSeen && Date.now() - drivesSeen.at < 15_000) return drivesSeen.drives;
    const look = probe ?? ((root: string) => fs.promises.stat(root));
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
    const drives = Promise.all(
        letters.map(l => {
            const root = `${l}:\\`;
            let timer: NodeJS.Timeout | undefined;
            const late = new Promise<false>(resolve => {
                timer = setTimeout(() => resolve(false), 1_000);
            });
            return Promise.race([look(root).then(() => true, () => false), late]).then(ok => {
                clearTimeout(timer);
                return ok ? root : null;
            });
        }),
    ).then(all => all.filter((r): r is string => r !== null));
    if (!probe) drivesSeen = { at: Date.now(), drives };
    return drives;
}

/**
 * The subfolders of `dir` (absolute or `~/…`; empty means home), for
 * choosing a workspace folder from another device. Only folder names are
 * given: whoever may ask can already open a workspace in any folder.
 */
export async function listFolders(dir: string, opts: { hidden?: boolean; home?: string } = {}): Promise<FolderListing> {
    const home = opts.home ?? os.homedir();
    const p = folderFromInput(dir, home);
    if (p === null) throw Object.assign(new Error('absolute path required'), { status: 400 });
    const win = process.platform === 'win32';
    const entries = await fs.promises.readdir(p, { withFileTypes: true });
    // Windows' old names kept as junctions in a profile (Application Data,
    // 「开始」菜单, NetHood, Recent…) are hidden in Explorer and lead into
    // the profile's own AppData; My Documents & co. refuse a normal user's
    // listing. Both are left out here too. A user's own link to a sibling
    // stays, and so does a reparse point that resolves to itself (OneDrive).
    let legacy: ((full: string) => Promise<boolean>) | null = null;
    if (win && !opts.hidden) {
        const appData = path.join(await fs.promises.realpath(p).catch(() => p), 'AppData').toLowerCase();
        legacy = async full => {
            const real = (await fs.promises.realpath(full).catch(() => full)).toLowerCase();
            if (real === appData || real.startsWith(appData + path.sep)) return true;
            return fs.promises.readdir(full).then(
                () => false,
                () => true,
            );
        };
    }
    const dirs: string[] = [];
    await Promise.all(
        entries.map(async e => {
            if (!opts.hidden && e.name.startsWith('.')) return;
            if (win && !opts.hidden && WINDOWS_HIDDEN.test(e.name)) return;
            let isDir = e.isDirectory();
            if (!isDir && e.isSymbolicLink()) {
                const full = path.join(p, e.name);
                isDir = await fs.promises.stat(full).then(
                    s => s.isDirectory(),
                    () => false,
                );
                if (isDir && legacy && (await legacy(full))) isDir = false;
            }
            if (isDir) dirs.push(e.name);
        }),
    );
    dirs.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
    const up = path.dirname(p);
    const out: FolderListing = { path: p, parent: up === p ? null : up, home, dirs };
    if (win) out.drives = await windowsDrives();
    return out;
}

/**
 * Makes the folder `name` in `dir` (as listFolders reads it) and returns its
 * path. The name is one folder's: no separators, not `.` or `..`.
 */
export async function makeFolder(dir: string, name: string, opts: { home?: string } = {}): Promise<string> {
    const n = name.trim();
    if (!n || n === '.' || n === '..' || /[/\\\0]/.test(n)) {
        throw Object.assign(new Error('not a folder name'), { status: 400 });
    }
    const { path: parent } = await listFolders(dir, { home: opts.home, hidden: true });
    const p = path.join(parent, n);
    await fs.promises.mkdir(p);
    return p;
}
