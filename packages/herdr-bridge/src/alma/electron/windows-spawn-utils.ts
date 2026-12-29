/**
 * Windows spawn helpers.
 *
 * From a GUI Electron host on Windows, spawning developer CLIs (`claude`,
 * `acpx`, ACP agents, …) is full of footguns:
 *
 *  - npm global installs ship a POSIX shim (extensionless shell script) PLUS a
 *    `.cmd`/`.ps1` wrapper. Under Git Bash, `which claude` returns the POSIX
 *    shim as an MSYS2 path (`/c/Users/.../claude`) which Windows `spawn` cannot
 *    execute → `ENOENT`.
 *  - Electron 38 bundles Node 22, where the post-CVE-2024-27980 behaviour makes
 *    `spawn('foo.cmd')` (no shell) throw — a `.cmd`/`.bat` must go through a
 *    shell or `cmd.exe /c`.
 *
 * These helpers normalise a command into a directly-spawnable `{command, args}`
 * pair so a plain `spawn(command, args)` (no `shell: true`) works — which also
 * makes it usable by third-party spawners that don't expose a `shell` option
 * (e.g. @mcpc-tech/acp-ai-provider).
 *
 * Everything here is a NO-OP off Windows, so macOS/Linux behaviour is unchanged.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

const isWindows = process.platform === 'win32';

/**
 * Convert an MSYS2 / Git-Bash / Cygwin POSIX path to a native Windows path.
 *   `/c/Users/foo`  -> `C:\Users\foo`
 *   `/e/A_software` -> `E:\A_software`
 * Leaves anything that isn't a `/<drive>/…` POSIX path untouched.
 */
export function msys2PathToWindows(p: string): string {
    if (!isWindows || !p) return p;
    const match = p.match(/^\/([a-zA-Z])\/(.*)$/);
    if (match) {
        const drive = match[1].toUpperCase();
        const rest = match[2].replace(/\//g, '\\');
        return path.win32.normalize(`${drive}:\\${rest}`);
    }
    return p;
}

/** Resolve a bare command name from PATH without blocking on `where.exe`. */
function whereCandidates(command: string): string[] {
    const result: string[] = [];
    const hasExtension = /\.[a-z0-9]+$/i.test(command);
    const extensions = hasExtension ? [''] : (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';');
    for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
        for (const extension of extensions) {
            const candidate = msys2PathToWindows(path.join(directory, `${command}${extension}`));
            if (existsSync(candidate)) result.push(candidate);
        }
    }
    return result;
}

export interface SpawnableCommand {
    command: string;
    args: string[];
}

/**
 * Normalise `(command, args)` into a form that `spawn(command, args)` can run
 * directly on Windows (no `shell: true` required).
 *
 * Resolution order on Windows:
 *   1. A real `.exe` (the bare command, an absolute exe, or one found via `where`)
 *      is spawned as-is.
 *   2. A `.cmd`/`.bat` wrapper is invoked through `cmd.exe /c call <wrapper> …`
 *      so it runs under modern Node without `shell: true` (see cmdWrapper).
 *   3. If nothing resolves, the (POSIX→Windows-normalised) command is returned
 *      unchanged so the caller still gets a meaningful spawn error.
 *
 * No-op (returns the inputs unchanged) on macOS/Linux.
 */
/**
 * cmd.exe /d /s /c call <wrapper> …. spawn quotes a wrapper under
 * C:\Program Files, and with /s cmd strips the first and last quote of a
 * line that starts with one: `"C:\Program Files\nodejs\npx.cmd" -y …` ran
 * `C:\Program`, so every npx-launched ACP agent failed to start (Discord:
 * wankeycheng). Led by `call`, the line no longer starts with a quote and
 * cmd keeps them.
 */
function cmdWrapper(wrapper: string, args: string[]): SpawnableCommand {
    return { command: 'cmd.exe', args: ['/d', '/s', '/c', 'call', wrapper, ...args] };
}

export function resolveSpawnableCommand(command: string, args: string[] = []): SpawnableCommand {
    if (!isWindows || !command) return { command, args };

    const normalized = msys2PathToWindows(command);
    const lower = normalized.toLowerCase();

    // Already a directly-spawnable native executable.
    if (lower.endsWith('.exe')) return { command: normalized, args };

    // A wrapper script we were handed directly → route through cmd.exe.
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
        return cmdWrapper(normalized, args);
    }

    // An absolute path with no/extensionless name (e.g. an MSYS2 shim): prefer a
    // sibling .exe/.cmd if present, else hand it back for a clear error.
    if (path.isAbsolute(normalized)) {
        const exe = `${normalized}.exe`;
        if (existsSync(exe)) return { command: exe, args };
        const cmd = `${normalized}.cmd`;
        if (existsSync(cmd)) return cmdWrapper(cmd, args);
        return { command: normalized, args };
    }

    // Bare command name: resolve via `where`, preferring a real .exe, then .cmd/.bat.
    const candidates = whereCandidates(command);
    const exe = candidates.find(c => c.toLowerCase().endsWith('.exe'));
    if (exe) return { command: exe, args };
    const wrapper = candidates.find(c => c.toLowerCase().endsWith('.cmd') || c.toLowerCase().endsWith('.bat'));
    if (wrapper) return cmdWrapper(wrapper, args);

    return { command: candidates[0] || normalized, args };
}
