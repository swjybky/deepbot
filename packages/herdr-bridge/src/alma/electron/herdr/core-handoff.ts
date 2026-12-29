import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HerdrRpcError } from './client';
import type { HerdrCoreClient } from './core-client';
import { machineOf } from './core-machine';
import { coreId, type CoreTerminal } from './core-snapshot';

const run = promisify(execFile);

async function shellParent(pid: number) {
    const out = await run('/bin/ps', ['-p', String(pid), '-o', 'ppid='], { timeout: 2_000 }).catch(() => null);
    const parent = Number(out?.stdout.trim());
    if (!Number.isSafeInteger(parent) || parent <= 1) return null;
    const info = await run('/bin/launchctl', ['print', 'pid/' + parent], { timeout: 2_000 }).catch(() => null);
    return { parent, ssh: info?.stdout.includes('name = com.openssh.sshd.') };
}

interface Holder {
    current: boolean;
    pid: number;
}

interface Handoff {
    client: Pick<HerdrCoreClient, 'call' | 'type'>;
    shell: (t: CoreTerminal) => boolean;
    waitForPrompt: () => Promise<void>;
    parentOf?: typeof shellParent;
}

// server.restart leaves existing programs in the old holder. The core can be
// in Aqua while a kept terminal, even one restored from sleep, is still in
// sshd's Background session. See server-go/internal/herdr/corehandoff.go.
export async function handoffShell(pane: string, t: CoreTerminal, { client, shell, waitForPrompt, parentOf = shellParent }: Handoff): Promise<CoreTerminal> {
    const pid = t.pid;
    if (machineOf(pane) || !t.keep || t.state !== 'live' || !pid || pid <= 1 || !Number.isSafeInteger(pid) || t.foreground?.pid !== pid || !shell(t)) return t;
    const status = () => client.call('server.status', {}, 2_000).catch(() => null) as Promise<{ holder?: Holder; holders?: Holder[] } | null>;
    const retired = (await status())?.holders?.filter(h => h.current === false);
    if (!retired?.length) return t;
    const old = await parentOf(pid);
    if (!old?.ssh || !retired.some(h => h.pid === old.parent)) return t;
    const hello = (await client.call('hello', {}, 2_000).catch(() => null)) as { login_session?: { gui?: boolean } } | null;
    if (hello?.login_session?.gui !== true) return t;

    const unavailable = new HerdrRpcError('invalid_state', 'pane ' + coreId(pane) + ' is not an available shell: waiting for a macOS desktop terminal');
    const get = () => client.call('terminal.get', { terminal: pane }, 5_000) as Promise<CoreTerminal>;
    const now = await get();
    if (!now.keep || now.pid !== pid || now.foreground?.pid !== pid || !shell(now)) throw unavailable;
    const name = (now.foreground.argv?.[0] || now.foreground.name || '').split('/').pop()?.replace(/^-/, '');
    // Only the idle root shell can replace itself. hc keep then brings the
    // same address back under the GUI holder. Never signal a PID from RPC.
    let line: string;
    if (name === 'fish') {
        line = ` test "$fish_pid" = ${pid}; and test (/bin/launchctl managername) = Background; and not jobs -q; and exec /bin/sh -c 'kill -HUP $$'`;
    } else if (name && ['sh', 'bash', 'dash', 'zsh', 'ksh'].includes(name)) {
        line = ` [ "$$" = ${pid} ] && [ "$(/bin/launchctl managername)" = Background ] && [ -z "$(jobs -p)" ] && exec /bin/sh -c 'kill -HUP $$'`;
    } else throw unavailable;
    await client.type(pane, line + '\r', { cols: now.cols ?? 80, rows: now.rows ?? 24 });
    const until = Date.now() + 12_000;
    while (Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 250));
        const next = await get().catch(() => null);
        if (!next?.pid || next.pid === pid || next.foreground?.pid !== next.pid) continue;
        const holder = await parentOf(next.pid);
        if (!holder || holder.ssh || holder.parent !== (await status())?.holder?.pid || !shell(next)) throw unavailable;
        await waitForPrompt();
        const ready = await get();
        if (ready.foreground?.pid !== next.pid || !shell(ready)) throw unavailable;
        return ready;
    }
    throw unavailable;
}
