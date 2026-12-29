import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

/**
 * herdr's JSON-lines socket API. The server answers one request per
 * connection, so every call dials afresh; an event subscription keeps its
 * connection open.
 */

export class HerdrRpcError extends Error {
    constructor(
        readonly code: string,
        message: string
    ) {
        super(message);
    }
}

/**
 * herdr's config directory, worked out the way herdr and Herdr GPUI do it:
 * `XDG_CONFIG_HOME`, then `%APPDATA%` on Windows, then `~/.config`.
 */
export function herdrConfigDir(env: NodeJS.ProcessEnv = process.env): string {
    if (env.XDG_CONFIG_HOME) return path.join(env.XDG_CONFIG_HOME, 'herdr');
    if (process.platform === 'win32' && env.APPDATA) return path.join(env.APPDATA, 'herdr');
    return path.join(os.homedir(), '.config', 'herdr');
}

/** The socket of a herdr session; `HERDR_SOCKET_PATH` (or `HERDR_SOCKET`) wins for the default one. */
export function herdrSocketPath(session?: string, env: NodeJS.ProcessEnv = process.env): string {
    const override = env.HERDR_SOCKET_PATH || env.HERDR_SOCKET;
    if (!session && override) return override;
    const base = herdrConfigDir(env);
    if (!session || session === 'default') return path.join(base, 'herdr.sock');
    return path.join(base, 'sessions', session, 'herdr.sock');
}

/**
 * Where herdr may be listening, most likely first. Each environment (Alma's
 * own, then the login shell's, which a herdr started from a terminal sees
 * and an app opened from the Dock doesn't) gives its override, its
 * `HERDR_SESSION`, and its config directory; the plain default comes last.
 */
export function herdrSocketCandidates(envs: NodeJS.ProcessEnv[]): string[] {
    const out: string[] = [];
    for (const env of envs) {
        out.push(herdrSocketPath(env.HERDR_SESSION || undefined, env));
        if (env.HERDR_SESSION) out.push(herdrSocketPath(undefined, env));
    }
    out.push(herdrSocketPath(undefined, {}));
    return [...new Set(out)];
}

/**
 * What to hand `net.createConnection` for a herdr socket path. On Windows
 * herdr listens on a named pipe called after the path, and the `.sock` file
 * itself only holds its pid, so a bare path fails with ENOTSOCK and Alma
 * thinks herdr is offline (Discord: Nanka).
 */
export function ipcPath(socket: string, platform: NodeJS.Platform = process.platform): string {
    if (platform !== 'win32' || PIPE.test(socket)) return socket;
    return `\\\\.\\pipe\\${socket}`;
}

const PIPE = /^[\\/]{2}[.?][\\/]pipe[\\/]/i;

/**
 * Whether there is a socket to try at this path. A Windows named pipe is
 * not a file: existsSync says no for `//./pipe/…` while connecting works,
 * so a pipe path is always worth a try (Discord: Laute).
 */
export function socketPresent(socket: string, platform: NodeJS.Platform = process.platform): boolean {
    if (platform === 'win32' && PIPE.test(socket)) return true;
    // herdr-core on Windows may listen on the pipe named after the path without writing the file.
    return fs.existsSync(socket) || (platform === 'win32' && fs.existsSync(ipcPath(socket, platform).replace(/\//g, '\\')));
}

/** Topology events: each one means the snapshot is worth reading again. */
export const TOPOLOGY_EVENTS = [
    'workspace.created',
    'workspace.updated',
    'workspace.metadata_updated',
    'workspace.renamed',
    'workspace.moved',
    'workspace.reordered',
    'workspace.closed',
    'workspace.focused',
    'worktree.created',
    'worktree.opened',
    'worktree.removed',
    'tab.created',
    'tab.closed',
    'tab.focused',
    'tab.renamed',
    'tab.moved',
    'pane.created',
    'pane.closed',
    'pane.updated',
    'pane.focused',
    'pane.moved',
    'pane.exited',
    'pane.agent_detected',
    'layout.updated',
];

const MAX_LINE = 64 * 1024 * 1024;

/**
 * The Go server's herdr call (server-go/internal/herdrsock), when it runs
 * in front of Node. herdr reads a new connection's request without blocking
 * and, finding nothing yet, sleeps 100ms before it looks again; Node writes
 * only once its 'connect' callback runs, and herdr's first read beat it on
 * a third to half of the calls, so keystrokes and screen reads each waited
 * 100ms more than in herdr's own app (Discord: tangcuyu). Go writes
 * straight after connecting, so the one-shot calls go through it.
 */
export interface HerdrCallRelay {
    url: string;
    secret: string;
}

let relay: HerdrCallRelay | null = null;

/** Sets (or, with null, clears) the relay every HerdrClient's call uses. */
export function setHerdrCallRelay(next: HerdrCallRelay | null): void {
    relay = next && next.url && next.secret ? next : null;
}

/**
 * One call through the relay: the answer line, or a HerdrRpcError for an
 * answer Go got from herdr's side (no socket, a timeout). null when the
 * relay itself could not be reached, so the caller dials herdr itself.
 */
async function relayCall(r: HerdrCallRelay, socket: string, line: string, timeoutMs: number): Promise<string | HerdrRpcError | null> {
    let res: Response;
    try {
        res = await fetch(r.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'X-Alma-Go-Secret': r.secret },
            body: JSON.stringify({ socket, line, timeoutMs }),
            signal: AbortSignal.timeout(timeoutMs + 2_000),
        });
    } catch {
        return null;
    }
    const text = await res.text().catch(() => null);
    if (text === null) return null;
    if (res.ok) return text;
    if (res.status !== 502) return null;
    try {
        const f = JSON.parse(text) as { code?: string; message?: string };
        return new HerdrRpcError(f.code || 'herdr_unavailable', f.message || 'herdr error');
    } catch {
        return null;
    }
}

function parseAnswer(line: string): unknown {
    const resp = JSON.parse(line);
    if (resp.error) throw new HerdrRpcError(resp.error.code ?? 'error', resp.error.message ?? 'herdr error');
    return resp.result;
}

export class HerdrClient {
    private seq = 0;

    /** The socket in use: the first candidate herdr answered on. */
    socket: string;

    /** `sockets` lists where herdr may be listening, most likely first. */
    constructor(readonly sockets: () => string[]) {
        this.socket = sockets()[0] ?? herdrSocketPath();
    }

    private nextId(): string {
        return `alma:${++this.seq}`;
    }

    /** One request, one answer. `timeoutMs` bounds the whole exchange. */
    async call(method: string, params: unknown = {}, timeoutMs = 10_000): Promise<unknown> {
        const line = JSON.stringify({ id: this.nextId(), method, params: params ?? {} });
        const r = relay && !ipcPath(this.socket).startsWith('\\\\') ? relay : null;
        if (r) {
            const got = await relayCall(r, this.socket, line, timeoutMs);
            if (got instanceof HerdrRpcError) throw got;
            if (got !== null) return parseAnswer(got);
        }
        return this.dial(line, timeoutMs);
    }

    /** The call over Node's own connection. */
    private dial(line: string, timeoutMs: number): Promise<unknown> {
        const method = (() => {
            try {
                return String(JSON.parse(line).method);
            } catch {
                return 'call';
            }
        })();
        return new Promise((resolve, reject) => {
            const conn = net.createConnection(ipcPath(this.socket));
            let buf = '';
            let settled = false;
            const finish = (err: Error | null, value?: unknown) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                conn.destroy();
                if (err) reject(err);
                else resolve(value);
            };
            // The check phase runs after the poll phase: an answer that came in
            // while Node was busy past the deadline is read before this gives up.
            const timer = setTimeout(() => setImmediate(() => finish(new HerdrRpcError('timeout', `${method} timed out`))), timeoutMs);
            conn.setEncoding('utf8');
            conn.on('connect', () => conn.write(line + '\n'));
            conn.on('data', chunk => {
                buf += chunk;
                if (buf.length > MAX_LINE) return finish(new HerdrRpcError('too_large', 'herdr answer too large'));
                const nl = buf.indexOf('\n');
                if (nl < 0) return;
                try {
                    finish(null, parseAnswer(buf.slice(0, nl)));
                } catch (e) {
                    finish(e as Error);
                }
            });
            conn.on('error', err => finish(new HerdrRpcError('herdr_unavailable', err.message)));
            conn.on('close', () => finish(new HerdrRpcError('herdr_unavailable', 'herdr closed the connection')));
        });
    }

    async snapshot(): Promise<Record<string, unknown>> {
        const res = (await this.call('session.snapshot', {}, 5_000)) as { snapshot?: Record<string, unknown> } | null;
        if (!res?.snapshot) throw new HerdrRpcError('empty_snapshot', 'herdr returned no snapshot');
        return res.snapshot;
    }

    /**
     * Calls `onEvent` for every topology event until the returned function is
     * called or the connection drops (`onClose`).
     */
    subscribe(onEvent: (event: string) => void, onClose: (err: Error) => void): () => void {
        const conn = net.createConnection(ipcPath(this.socket));
        let buf = '';
        let first = true;
        let closed = false;
        const close = (err: Error) => {
            if (closed) return;
            closed = true;
            conn.destroy();
            onClose(err);
        };
        conn.setEncoding('utf8');
        conn.on('connect', () => {
            const subscriptions = TOPOLOGY_EVENTS.map(type => ({ type }));
            conn.write(JSON.stringify({ id: this.nextId(), method: 'events.subscribe', params: { subscriptions } }) + '\n');
        });
        conn.on('data', chunk => {
            buf += chunk;
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                try {
                    const msg = JSON.parse(line);
                    if (first) {
                        first = false;
                        if (msg.error) return close(new HerdrRpcError(msg.error.code ?? 'error', msg.error.message ?? 'subscribe failed'));
                        continue;
                    }
                    if (typeof msg.event === 'string') onEvent(msg.event);
                } catch {
                    /* a malformed line is skipped */
                }
            }
            if (buf.length > MAX_LINE) close(new Error('event line too large'));
        });
        conn.on('error', err => close(err));
        conn.on('close', () => close(new Error('herdr closed the event stream')));
        return () => {
            closed = true;
            conn.destroy();
        };
    }
}
