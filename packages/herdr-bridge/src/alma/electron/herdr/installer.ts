import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * Runs a tool's own official installer (Herdr Core's, Claude Code's,
 * Codex's…) for someone who has never opened a terminal: the script is
 * fetched by Alma, run with no terminal and nothing to answer, and its
 * download is watched on disk so the sidebar can draw a real progress bar.
 *
 * The scripts print little or nothing while they work, but they all
 * download into a temp folder (mktemp honours TMPDIR, PowerShell's
 * GetTempPath() TMP/TEMP) or into a folder of their own. Alma points the
 * temp folder at one it made and measures the largest file appearing
 * there against the size the release says it has.
 *
 * A failure is an InstallError: a sentence the user can act on, a code
 * the apps word in their own language, and the run's whole output for
 * "Copy details" and the bug report.
 */

export type InstallStep = 'check' | 'download' | 'install' | 'start';

/**
 * What kind of failure it was, for the apps to word: `network` (no
 * connection, a proxy, a firewall), `region` (the vendor doesn't serve the
 * user's country), `checksum` (a damaged download), `disk` (full),
 * `permission`, `timeout`, `unsupported` (no build for this computer),
 * `needs` (a tool the installer needs is missing), or `failed`.
 */
export type InstallErrorCode = 'network' | 'region' | 'checksum' | 'disk' | 'permission' | 'timeout' | 'unsupported' | 'needs' | 'failed';

export class InstallError extends Error {
    constructor(
        message: string,
        readonly code: InstallErrorCode,
        readonly log: string
    ) {
        super(message);
        this.name = 'InstallError';
    }
}

export interface InstallerSpec {
    /** Shown in the log: "Herdr Core", "Claude Code". */
    name: string;
    /** The official installer's URL. */
    script: string;
    /** How it runs: a POSIX sh script, a bash script, or PowerShell. */
    shell: 'sh' | 'bash' | 'ps1';
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    /** Folders the download lands in besides the run's own temp folder. */
    watch?: string[];
    /** The download's size in bytes, when the release says; null when it doesn't. */
    size?: () => Promise<number | null>;
}

export interface InstallerProgress {
    step: 'download' | 'install';
    /** 0..1 while the download's size is known; absent when it isn't. */
    progress?: number;
}

export type Installer = (spec: InstallerSpec, onProgress: (p: InstallerProgress) => void) => Promise<{ log: string }>;

const LOG_LINES = 300;
const POLL_MS = 250;

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\r/g;

/** The run's output, the last LOG_LINES lines of it, without colours. */
export class LogTail {
    private lines: string[] = [];
    private partial: Record<string, string> = {};

    constructor(private readonly max = LOG_LINES) {}

    push(line: string): void {
        this.lines.push(line);
        if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
    }

    /** Takes a chunk of a stream's output; whole lines are kept as they end. */
    write(stream: string, chunk: string): void {
        const text = (this.partial[stream] ?? '') + chunk.replace(ANSI, '');
        const parts = text.split('\n');
        this.partial[stream] = parts.pop() ?? '';
        for (const l of parts) if (l.trim()) this.push(l.trimEnd());
    }

    text(): string {
        const rest = Object.values(this.partial).filter(l => l.trim());
        return [...this.lines, ...rest].join('\n');
    }
}

/** The last line of output that says something, for the one-line message. */
export function lastMeaningfulLine(log: string): string {
    const lines = log
        .split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('$ ') && !/^[-=*#.\s]+$/.test(l));
    for (let i = lines.length - 1; i >= 0; i--) {
        if (/error|fail|cannot|can't|unable|denied|not |no build|needs|damaged|mismatch|unsupported|refused|timed out/i.test(lines[i])) return lines[i];
    }
    return lines[lines.length - 1] ?? '';
}

/** Which kind of failure the output reads as (see InstallErrorCode). */
export function classifyFailure(log: string): InstallErrorCode {
    if (/supported-countries|not available in your (country|region)|unsupported (country|region)/i.test(log)) return 'region';
    if (/no space left|ENOSPC|disk (is )?full/i.test(log)) return 'disk';
    if (/checksum|damaged|sha-?256 mismatch/i.test(log)) return 'checksum';
    if (/no build for|not supported|unsupported (operating system|architecture|platform)|runs on Linux and macOS/i.test(log)) return 'unsupported';
    if (
        /could not resolve|couldn't resolve|failed to connect|connection (refused|reset|timed out)|cannot reach|download failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|SSL|certificate|fetch failed|network|proxy|Operation timed out|HTTP (4|5)\d\d|returned error: (4|5)\d\d/i.test(
            log
        )
    )
        return 'network';
    if (/permission denied|EACCES|EPERM|operation not permitted|read-only file system/i.test(log)) return 'permission';
    if (/needs (curl|tar|bash|unzip)|command not found|neither is installed|is required/i.test(log)) return 'needs';
    return 'failed';
}

/** The largest file under dir (three levels deep) changed since `since`, in bytes. */
export function largestNewFile(dir: string, since: number, depth = 3): number {
    let best = 0;
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return 0;
    }
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (depth > 0) best = Math.max(best, largestNewFile(p, since, depth - 1));
            continue;
        }
        if (!e.isFile()) continue;
        try {
            const st = fs.statSync(p);
            // A file's mtime may be the server's (curl -R) or a second behind.
            if (st.mtimeMs >= since - 2_000 || st.ctimeMs >= since - 2_000) best = Math.max(best, st.size);
        } catch {
            /* gone already */
        }
    }
    return best;
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: ctrl.signal, redirect: 'follow' });
        if (!res.ok) throw new Error(`${new URL(url).host} answered HTTP ${res.status}`);
        return await res.text();
    } catch (err) {
        if (ctrl.signal.aborted) throw new Error(`cannot reach ${new URL(url).host}: timed out`);
        const cause = (err as { cause?: { code?: string; message?: string } }).cause;
        const why = cause?.code || cause?.message || (err instanceof Error ? err.message : String(err));
        throw new Error(`cannot reach ${new URL(url).host}: ${why}`);
    } finally {
        clearTimeout(timer);
    }
}

/** A JSON document over the network, or null on any trouble (used for sizes only). */
export async function fetchJson(url: string, timeoutMs = 8_000): Promise<unknown> {
    try {
        return JSON.parse(await fetchText(url, timeoutMs));
    } catch {
        return null;
    }
}

/** A download's Content-Length, or null. */
export async function contentLength(url: string, timeoutMs = 8_000): Promise<number | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(url, { method: 'HEAD', signal: ctrl.signal, redirect: 'follow' });
        const n = Number(res.headers.get('content-length'));
        return res.ok && Number.isFinite(n) && n > 0 ? n : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
    return new Promise(resolve => {
        const t = setTimeout(() => resolve(fallback), ms);
        p.then(
            v => {
                clearTimeout(t);
                resolve(v);
            },
            () => {
                clearTimeout(t);
                resolve(fallback);
            }
        );
    });
}

/** Runs an official installer (see the top of this file). */
export const runInstaller: Installer = async (spec, onProgress) => {
    const log = new LogTail();
    const win = spec.shell === 'ps1';
    log.push(win ? `$ irm ${spec.script} | iex` : `$ curl -fsSL ${spec.script} | ${spec.shell}`);
    log.push(`# ${os.type()} ${os.release()} ${process.arch}`);
    onProgress({ step: 'download' });
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'alma-install-'));
    const tmp = path.join(stage, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const fail = (message: string, code?: InstallErrorCode): never => {
        log.push(message);
        const text = log.text();
        throw new InstallError(message, code ?? classifyFailure(text), text);
    };
    try {
        let script: string;
        try {
            script = await fetchText(spec.script, 60_000);
        } catch (err) {
            return fail(err instanceof Error ? err.message : String(err), 'network');
        }
        if (/^\s*<(!doctype|html)/i.test(script)) {
            return fail(`${new URL(spec.script).host} sent a web page instead of the installer (a proxy or a captive portal?)`, 'network');
        }
        const file = path.join(stage, win ? 'install.ps1' : 'install.sh');
        fs.writeFileSync(file, script, { mode: 0o700 });
        const size = spec.size ? await withTimeout(spec.size(), 10_000, null) : null;

        const env: NodeJS.ProcessEnv = { ...(spec.env ?? process.env), TMPDIR: tmp, TMP: tmp, TEMP: tmp };
        // Nothing to answer: the scripts ask only when there is a terminal.
        delete env.TERM_PROGRAM;
        env.TERM = 'dumb';
        env.NONINTERACTIVE = '1';
        const [file0, args] = win
            ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]]
            : [spec.shell === 'bash' ? 'bash' : '/bin/sh', [file]];
        const started = Date.now();
        const watch = [tmp, ...(spec.watch ?? [])];
        let best = 0;
        let sent = -1;
        const tick = () => {
            for (const d of watch) best = Math.max(best, largestNewFile(d, started));
            if (!size) return;
            const p = Math.min(best / size, 1);
            // Whole percents only: the state goes to every client.
            const pct = Math.floor(p * 100);
            if (pct === sent) return;
            sent = pct;
            onProgress(p >= 0.999 ? { step: 'install', progress: 1 } : { step: 'download', progress: p });
        };
        const timer = setInterval(tick, POLL_MS);
        const timeoutMs = spec.timeoutMs ?? 10 * 60_000;
        let timedOut = false;
        try {
            const code = await new Promise<number | null>((resolve, reject) => {
                const child = spawn(file0, args, {
                    cwd: os.homedir(),
                    env,
                    stdio: ['ignore', 'pipe', 'pipe'],
                    windowsHide: true,
                    // Its own session: no terminal to take over or to ask on.
                    detached: !win,
                });
                child.stdout?.setEncoding('utf8').on('data', (d: string) => log.write('out', d));
                child.stderr?.setEncoding('utf8').on('data', (d: string) => log.write('err', d));
                const kill = setTimeout(() => {
                    timedOut = true;
                    try {
                        if (!win && child.pid) process.kill(-child.pid, 'SIGKILL');
                        else child.kill('SIGKILL');
                    } catch {
                        child.kill('SIGKILL');
                    }
                }, timeoutMs);
                child.on('error', err => {
                    clearTimeout(kill);
                    reject(err);
                });
                child.on('close', c => {
                    clearTimeout(kill);
                    resolve(c);
                });
            }).catch((err: unknown) => fail(`could not run the installer: ${err instanceof Error ? err.message : String(err)}`, 'needs'));
            tick();
            if (timedOut) return fail(`the ${spec.name} installer took longer than ${Math.round(timeoutMs / 60_000)} minutes`, 'timeout');
            if (code !== 0) {
                const why = lastMeaningfulLine(log.text()) || `the ${spec.name} installer stopped (exit ${code})`;
                return fail(why.replace(/^hc: /, ''));
            }
        } finally {
            clearInterval(timer);
        }
        onProgress({ step: 'install', progress: size ? 1 : undefined });
        return { log: log.text() };
    } finally {
        fs.rm(stage, { recursive: true, force: true }, () => {});
    }
};
