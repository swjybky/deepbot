/**
 * Active subagent detection across coding agent transcripts (Claude Code,
 * Codex, pi/omp, agy) — parity mirror of
 * `server-go/internal/herdrtranscript/subagents_active.go`.
 *
 * Determines whether a session whose main agent is currently idle/done still
 * has one or more background subagents or teammates actively working, so the
 * session stays in "Working" / "进行中".
 */
import fs from 'fs';
import path from 'path';
import { findAgyTranscript } from './agy-session';
import { agyArg, validSessionId } from './transcript';

export interface PendingSubagent {
    kind: 'claude_bg' | 'claude_teammate' | 'pi' | 'agy' | 'codex';
    callId?: string;
    agentId?: string;
    name?: string;
    sessionFile?: string;
    launchedAtMs: number;
}

export interface SubagentCheckOpts {
    agyDirs?: () => string[];
    codexHomes?: () => string[];
    isSubagentTranscriptDone?: (agent: 'agy' | 'codex', file: string) => boolean;
}

export const SUBAGENT_STALE_MS = 30 * 60_000;
export const SUBAGENT_LAUNCH_GRACE_MS = 30_000;

const RE_TOOL_USE_ID = /<tool-use-id>\s*([A-Za-z0-9_-]{1,128})\s*<\/tool-use-id>/;
const RE_TASK_ID = /<task-id>\s*([A-Za-z0-9_-]{1,64})\s*<\/task-id>/;
const RE_TASK_SUMMARY = /<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/;
const RE_OUTPUT_FILE = /<output-file>\s*([^<\n]+?)\s*<\/output-file>/;
const RE_TEAMMATE = /<teammate-message\b([^>]*)>([\s\S]*?)<\/teammate-message>/g;
const RE_ATTR = /([a-zA-Z_][\w-]*)="([^"]*)"/g;
const RE_AGENT_ID_TEXT = /\bagentId\s*[:=]\s*([A-Za-z0-9_-]{1,128})/i;
const RE_AGY_CONV_JSON = /"conversation(?:Id|_id)"\s*:\s*"([A-Za-z0-9_-]{1,128})"/;
const RE_AGY_CONV_TEXT = /\bconversation(?:[ _]?id)\s*[:=]\s*([A-Za-z0-9_-]{1,128})/i;
const RE_AGY_MESSAGE = /\[Message\] timestamp=(\S+) sender=(\S+) [^\n]*?content=([^\n]*)/g;
const RE_CODEX_SUBAGENT_NOTIF = /<subagent_notification>([\s\S]*?)<\/subagent_notification>/g;

const AGY_RESTARTED = '[Notice] All your subagents and background tasks have been stopped';

function parseJson(raw: string): Record<string, any> | null {
    try {
        const v = JSON.parse(raw);
        return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    } catch {
        return null;
    }
}

function timestampMs(v: unknown, fallback: number): number {
    if (typeof v === 'string') {
        const t = Date.parse(v);
        if (Number.isFinite(t) && t > 0) return t;
    }
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
    return fallback;
}

function unescapeXml(s: string): string {
    return s
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function blocksOf(content: unknown): Record<string, any>[] {
    if (typeof content === 'string') return [{ type: 'text', text: content }];
    if (Array.isArray(content)) return content.filter(b => b && typeof b === 'object');
    return [];
}

function extractAgentIdFromContent(content: unknown): string {
    if (typeof content === 'string') {
        const m = RE_AGENT_ID_TEXT.exec(content);
        return m ? m[1] : '';
    }
    if (Array.isArray(content)) {
        for (const b of content) {
            if (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string') {
                const m = RE_AGENT_ID_TEXT.exec((b as { text: string }).text);
                if (m) return m[1];
            }
        }
    }
    return '';
}

function isClaudeSubagentNotification(summary: string, outputFile: string): boolean {
    if (summary.startsWith('Agent ') || summary.startsWith('Subagent ')) return true;
    return outputFile.replace(/\\/g, '/').includes('/subagents/');
}

function parseClaudePendingSubagents(lines: string[], fallbackMs: number): PendingSubagent[] {
    interface Launch {
        name: string;
        runInBg: boolean;
        teamName: string;
        teammateName: string;
        recipient: string;
        isShutdown: boolean;
        at: number;
    }
    const launches = new Map<string, Launch>();
    const bgByCall = new Map<string, PendingSubagent>();
    const teammates = new Map<string, PendingSubagent>();

    const setTeammate = (name: string, at: number) => {
        if (!name) return;
        const existing = teammates.get(name);
        if (existing) {
            existing.launchedAtMs = at;
            return;
        }
        teammates.set(name, { kind: 'claude_teammate', name, launchedAtMs: at });
    };

    for (const raw of lines) {
        if (!raw.includes('"tool_use"') && !raw.includes('"tool_result"') && !raw.includes('task-notification') && !raw.includes('teammate-message')) {
            continue;
        }
        const e = parseJson(raw);
        if (!e || e.isSidechain) continue;
        const typ = e.type;
        // A background task that ends while the turn is still going is told
        // in an attachment (`queued_command`), never as a user message: read
        // there too, or an agent that finished mid-turn reads as running and
        // keeps the chat "working" after the turn is over (Discord: Ian).
        const queued = typ === 'attachment' && e.attachment?.type === 'queued_command';
        if (typ !== 'assistant' && typ !== 'user' && !queued) continue;
        const at = timestampMs(e.timestamp, fallbackMs);
        const blocks = queued ? blocksOf(e.attachment?.prompt) : blocksOf(e.message?.content);
        const userTyp = queued ? 'user' : typ;
        const userTexts: string[] = [];

        for (const b of blocks) {
            const btype = b.type;
            if (typ === 'assistant' && btype === 'tool_use') {
                const name = typeof b.name === 'string' ? b.name : '';
                const callId = typeof b.id === 'string' ? b.id : '';
                if (!callId) continue;
                const input = b.input && typeof b.input === 'object' ? b.input : {};
                if (name === 'Agent' || name === 'Task') {
                    launches.set(callId, {
                        name,
                        runInBg: input.run_in_background === true || input.background === true,
                        teamName: typeof input.team_name === 'string' ? input.team_name.trim() : '',
                        teammateName: typeof input.name === 'string' ? input.name.trim() : '',
                        recipient: '',
                        isShutdown: false,
                        at,
                    });
                } else if (name === 'SendMessage') {
                    const rec = typeof input.recipient === 'string' ? input.recipient : typeof input.to === 'string' ? input.to : '';
                    const msgType = typeof input.type === 'string' ? input.type : typeof input.message?.type === 'string' ? input.message.type : '';
                    launches.set(callId, {
                        name,
                        runInBg: false,
                        teamName: '',
                        teammateName: '',
                        recipient: rec.trim(),
                        isShutdown: msgType === 'shutdown_request',
                        at,
                    });
                } else if (name === 'TeamDelete') {
                    launches.set(callId, { name, runInBg: false, teamName: '', teammateName: '', recipient: '', isShutdown: false, at });
                }
            } else if (typ === 'user' && btype === 'tool_result') {
                const callId = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
                if (!callId || b.is_error === true) continue;
                const launch = launches.get(callId);
                const tr = e.toolUseResult && typeof e.toolUseResult === 'object' ? e.toolUseResult : null;
                const trStatus = typeof tr?.status === 'string' ? tr.status : '';
                const trAsync = tr?.isAsync === true || trStatus === 'async_launched';
                const trTeammate = trStatus === 'teammate_spawned';
                if (launch?.name === 'TeamDelete') {
                    teammates.clear();
                    continue;
                }
                if (launch?.name === 'SendMessage') {
                    if (launch.recipient && !launch.isShutdown) setTeammate(launch.recipient, at);
                    continue;
                }
                if (trTeammate || (launch && (launch.name === 'Agent' || launch.name === 'Task') && launch.teamName && launch.teammateName)) {
                    const tmName = launch?.teammateName || (typeof tr?.name === 'string' ? tr.name : '');
                    setTeammate(tmName.trim(), at);
                    continue;
                }
                if ((!launch || launch.name === 'Agent' || launch.name === 'Task') && (trAsync || (launch && launch.runInBg))) {
                    const agentId = (typeof tr?.agentId === 'string' ? tr.agentId : '') || extractAgentIdFromContent(b.content);
                    const launchAt = at || launch?.at || 0;
                    bgByCall.set(callId, {
                        kind: 'claude_bg',
                        callId,
                        agentId: agentId.trim() || undefined,
                        launchedAtMs: launchAt,
                    });
                }
            } else if (userTyp === 'user' && btype === 'text' && typeof b.text === 'string' && b.text) {
                userTexts.push(b.text);
            }
        }

        if (userTexts.length === 0) continue;
        const joined = userTexts.join('\n');
        if (joined.includes('<task-notification>')) {
            const notifToolUseId = RE_TOOL_USE_ID.exec(joined)?.[1] ?? '';
            const notifTaskId = RE_TASK_ID.exec(joined)?.[1] ?? '';
            const notifSummary = RE_TASK_SUMMARY.exec(joined)?.[1] ? unescapeXml(RE_TASK_SUMMARY.exec(joined)![1]).trim() : '';
            const notifOut = RE_OUTPUT_FILE.exec(joined)?.[1] ?? '';
            let matched = false;
            if (notifToolUseId && bgByCall.has(notifToolUseId)) {
                bgByCall.delete(notifToolUseId);
                matched = true;
            }
            if (!matched && notifTaskId) {
                for (const [cid, p] of bgByCall) {
                    if (p.agentId === notifTaskId || p.callId === notifTaskId) {
                        bgByCall.delete(cid);
                        matched = true;
                        break;
                    }
                }
            }
            if (!matched && !notifToolUseId && isClaudeSubagentNotification(notifSummary, notifOut)) {
                for (const [cid, p] of bgByCall) {
                    if (!p.agentId) {
                        bgByCall.delete(cid);
                        break;
                    }
                }
            }
        }
        if (joined.includes('<teammate-message')) {
            RE_TEAMMATE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = RE_TEAMMATE.exec(joined))) {
                const attrs: Record<string, string> = {};
                RE_ATTR.lastIndex = 0;
                let a: RegExpExecArray | null;
                while ((a = RE_ATTR.exec(m[1]))) attrs[a[1]] = a[2];
                const body = m[2].trim();
                if (!body.startsWith('{')) continue;
                const v = parseJson(body);
                if (!v) continue;
                const mt = v.type;
                if (mt !== 'idle_notification' && mt !== 'shutdown_approved' && mt !== 'shutdown_response') continue;
                const from = (attrs.teammate_id || (typeof v.from === 'string' ? v.from : '')).trim();
                if (from) teammates.delete(from);
            }
        }
    }

    return [...bgByCall.values(), ...teammates.values()];
}

function parsePiPendingSubagents(lines: string[], fallbackMs: number): PendingSubagent[] {
    const byId = new Map<string, PendingSubagent>();
    for (const raw of lines) {
        if (!raw.includes('"subagents:record"') && !raw.includes('"background"')) continue;
        const e = parseJson(raw);
        if (!e) continue;
        const at = timestampMs(e.timestamp, fallbackMs);
        if (e.type === 'custom' && e.customType === 'subagents:record') {
            const data = e.data && typeof e.data === 'object' ? e.data : null;
            const id = typeof data?.id === 'string' ? data.id : '';
            if (!id) continue;
            const status = typeof data?.status === 'string' ? data.status : '';
            if (status === 'queued' || status === 'running') {
                byId.set(id, {
                    kind: 'pi',
                    agentId: id,
                    sessionFile: typeof data?.sessionFile === 'string' ? data.sessionFile : undefined,
                    launchedAtMs: timestampMs(data?.startedAt, at),
                });
            } else {
                byId.delete(id);
            }
            continue;
        }
        if (e.type === 'message' && e.message?.role === 'toolResult' && e.message?.isError !== true) {
            const details = e.message?.details;
            if (details?.status !== 'background') continue;
            const callId = typeof e.message?.toolCallId === 'string' ? e.message.toolCallId : '';
            const id = (typeof details?.agentId === 'string' ? details.agentId : '') || callId;
            if (!id) continue;
            byId.set(id, {
                kind: 'pi',
                callId: callId || undefined,
                agentId: id,
                launchedAtMs: timestampMs(e.message?.timestamp, at),
            });
        }
    }
    return [...byId.values()];
}

function extractAgyConversationId(content: string): string {
    return RE_AGY_CONV_JSON.exec(content)?.[1] ?? RE_AGY_CONV_TEXT.exec(content)?.[1] ?? '';
}

// agy's own word that an agent stopped without a message from it: canceled
// by the user, or gone idle with or without a report.
const RE_AGY_IDLE = /Subagent ([^\n]{1,200}?) (?:has been explicitly cancell?ed|has gone idle|went idle)/g;

function parseAgyPendingSubagents(lines: string[], fallbackMs: number): PendingSubagent[] {
    const parsed: { step: number; obj: Record<string, any> }[] = [];
    for (const raw of lines) {
        const e = parseJson(raw);
        if (!e || typeof e.step_index !== 'number' || e.step_index < 0) continue;
        parsed.push({ step: e.step_index, obj: e });
    }
    let floor = Infinity;
    const keep = new Array<boolean>(parsed.length).fill(false);
    for (let i = parsed.length - 1; i >= 0; i--) {
        keep[i] = parsed[i].step < floor;
        floor = Math.min(floor, parsed[i].step);
    }

    const byId = new Map<string, PendingSubagent>();
    const upsert = (id: string, at: number) => {
        if (!id) return;
        const existing = byId.get(id);
        if (existing) existing.launchedAtMs = at;
        else byId.set(id, { kind: 'agy', agentId: id, launchedAtMs: at });
    };

    // The agent that launched this session wrote its first message: a report
    // to it ends the work, nothing is waited for.
    let parent = '';
    let waiting: { name: string; recipient: string; action: string; killIds: string[] }[] = [];
    for (let i = 0; i < parsed.length; i++) {
        if (!keep[i]) continue;
        const e = parsed[i].obj;
        const at = timestampMs(e.created_at, fallbackMs);
        if (e.type === 'PLANNER_RESPONSE') {
            waiting = [];
            const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
            for (const c of calls) {
                const name = typeof c?.name === 'string' ? c.name : '';
                const args = c?.args && typeof c.args === 'object' ? c.args : {};
                const pc = { name, recipient: '', action: '', killIds: [] as string[] };
                // Each argument is JSON text (agyArg), a string with quotes of
                // its own (Discord: eon lee).
                const str = (v: unknown) => (typeof v === 'string' ? v : '');
                if (name === 'send_message') {
                    pc.recipient = str(agyArg(args.Recipient));
                } else if (name === 'manage_subagents') {
                    pc.action = str(agyArg(args.Action));
                    const ids = agyArg(args.ConversationIds);
                    if (Array.isArray(ids)) {
                        pc.killIds = ids.filter((x: unknown): x is string => typeof x === 'string' && !!x);
                    }
                }
                waiting.push(pc);
            }
        } else if (e.type === 'GENERIC') {
            const pc = waiting.shift();
            if (!pc || e.status === 'ERROR') continue;
            const content = typeof e.content === 'string' ? e.content : '';
            if (pc.name === 'invoke_subagent') {
                const cid = extractAgyConversationId(content);
                if (cid) upsert(cid, at);
            } else if (pc.name === 'send_message' && pc.recipient !== parent) {
                upsert(pc.recipient, at);
            } else if (pc.name === 'manage_subagents') {
                if (pc.action === 'kill_all') byId.clear();
                else if (pc.action === 'kill') for (const id of pc.killIds) byId.delete(id);
            }
        } else if (e.type === 'SYSTEM_MESSAGE' && typeof e.content === 'string' && e.content) {
            if (e.content.includes(AGY_RESTARTED)) {
                byId.clear();
                continue;
            }
            RE_AGY_MESSAGE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = RE_AGY_MESSAGE.exec(e.content))) {
                byId.delete(m[2]);
                if (parsed[i].step === 0 && m[2] !== 'system') parent = m[2];
            }
            for (const [, name] of e.content.matchAll(RE_AGY_IDLE)) {
                for (const id of [...byId.keys()]) if (name.includes(id)) byId.delete(id);
            }
        }
    }
    return [...byId.values()];
}

function codexAgentIdFromObj(v: Record<string, any> | null): string {
    if (!v) return '';
    for (const k of ['agent_id', 'thread_id', 'id']) {
        if (typeof v[k] === 'string' && v[k].trim()) return v[k].trim();
    }
    return '';
}

function codexOutputText(raw: unknown): string {
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
        return raw
            .filter(b => b && typeof b === 'object' && (b.type === 'input_text' || b.type === 'output_text') && typeof b.text === 'string')
            .map(b => b.text)
            .join('\n');
    }
    return '';
}

function codexStatusTerminal(st: unknown): boolean {
    if (typeof st === 'string') {
        const s = st.trim().toLowerCase();
        return ['completed', 'done', 'errored', 'error', 'failed', 'shutdown', 'interrupted', 'not_found', 'cancelled', 'canceled'].includes(s);
    }
    if (st && typeof st === 'object' && !Array.isArray(st)) {
        const o = st as Record<string, unknown>;
        return ['completed', 'errored', 'failed', 'shutdown', 'interrupted', 'not_found'].some(k => k in o);
    }
    return false;
}

function parseCodexPendingSubagents(lines: string[], fallbackMs: number): PendingSubagent[] {
    const calls = new Map<string, { kind: 'spawn' | 'send' | 'wait' | 'close'; agentId: string }>();
    const byId = new Map<string, PendingSubagent>();
    const upsert = (id: string, callId: string, at: number) => {
        if (!id) return;
        const existing = byId.get(id);
        if (existing) {
            existing.launchedAtMs = at;
            if (callId) existing.callId = callId;
            return;
        }
        byId.set(id, { kind: 'codex', callId: callId || undefined, agentId: id, launchedAtMs: at });
    };

    for (const raw of lines) {
        if (!raw.includes('"response_item"')) continue;
        if (
            !raw.includes('spawn_agent') &&
            !raw.includes('close_agent') &&
            !raw.includes('send_input') &&
            !raw.includes('wait') &&
            !raw.includes('subagent_notification') &&
            !raw.includes('"function_call_output"') &&
            !raw.includes('"custom_tool_call_output"')
        ) {
            continue;
        }
        const e = parseJson(raw);
        if (!e || e.type !== 'response_item' || !e.payload || typeof e.payload !== 'object') continue;
        const pl = e.payload;
        const at = timestampMs(e.timestamp, fallbackMs);
        const ptype = pl.type;
        if (ptype === 'function_call' || ptype === 'custom_tool_call') {
            const name = typeof pl.name === 'string' ? pl.name : '';
            const callId = typeof pl.call_id === 'string' ? pl.call_id : '';
            const argStr = typeof pl.arguments === 'string' ? pl.arguments : typeof pl.input === 'string' ? pl.input : '';
            const args = argStr ? parseJson(argStr) : null;
            if (name === 'spawn_agent' && callId) {
                calls.set(callId, { kind: 'spawn', agentId: '' });
            } else if (name === 'close_agent') {
                const aid = codexAgentIdFromObj(args);
                if (aid) byId.delete(aid);
                if (callId) calls.set(callId, { kind: 'close', agentId: aid });
            } else if (name === 'send_input' && callId) {
                calls.set(callId, { kind: 'send', agentId: codexAgentIdFromObj(args) });
            } else if ((name === 'wait' || name === 'wait_agent') && callId) {
                calls.set(callId, { kind: 'wait', agentId: '' });
            }
        } else if (ptype === 'function_call_output' || ptype === 'custom_tool_call_output') {
            const callId = typeof pl.call_id === 'string' ? pl.call_id : '';
            const ck = calls.get(callId);
            if (!ck) continue;
            const outStr = codexOutputText(pl.output);
            if (ck.kind === 'spawn') {
                const aid = codexAgentIdFromObj(parseJson(outStr));
                if (aid) upsert(aid, callId, at);
            } else if (ck.kind === 'send') {
                if (ck.agentId && !outStr.toLowerCase().includes('"error"')) upsert(ck.agentId, callId, at);
            } else if (ck.kind === 'close') {
                if (ck.agentId) byId.delete(ck.agentId);
            } else if (ck.kind === 'wait') {
                const v = parseJson(outStr);
                const statusMap = v?.status && typeof v.status === 'object' && !Array.isArray(v.status) ? (v.status as Record<string, unknown>) : null;
                if (statusMap) {
                    for (const [aid, st] of Object.entries(statusMap)) {
                        if (codexStatusTerminal(st)) byId.delete(aid);
                    }
                }
            }
        } else if (ptype === 'message' && pl.role === 'user') {
            const text = codexOutputText(pl.content);
            if (!text.includes('<subagent_notification>')) continue;
            RE_CODEX_SUBAGENT_NOTIF.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = RE_CODEX_SUBAGENT_NOTIF.exec(text))) {
                const v = parseJson(m[1].trim());
                const aid = codexAgentIdFromObj(v);
                if (aid && codexStatusTerminal(v?.status)) byId.delete(aid);
            }
        }
    }
    return [...byId.values()];
}

export function parsePendingSubagents(agent: string, lines: string[], fallbackMs: number): PendingSubagent[] {
    if (agent === 'claude') return parseClaudePendingSubagents(lines, fallbackMs);
    if (agent === 'pi' || agent === 'omp') return parsePiPendingSubagents(lines, fallbackMs);
    if (agent === 'agy') return parseAgyPendingSubagents(lines, fallbackMs);
    if (agent === 'codex') return parseCodexPendingSubagents(lines, fallbackMs);
    return [];
}

function statMtime(file: string): number | null {
    try {
        return fs.statSync(file).mtimeMs;
    } catch {
        return null;
    }
}

function findCodexTranscriptInHomes(id: string, homes: string[]): string | null {
    if (!validSessionId(id)) return null;
    const list = (dir: string): string[] => {
        try {
            return fs.readdirSync(dir);
        } catch {
            return [];
        }
    };
    const mine = (f: string) =>
        f.startsWith('rollout-') && f.endsWith('.jsonl') && (f.endsWith(`-${id}.jsonl`) || f.includes(`-${id}_`) || f.endsWith(`_${id}.jsonl`));
    let best: string | null = null;
    let bestAt = -Infinity;
    for (const h of homes) {
        const root = path.join(h, 'sessions');
        for (const y of list(root)) {
            for (const m of list(path.join(root, y))) {
                for (const d of list(path.join(root, y, m))) {
                    const dir = path.join(root, y, m, d);
                    for (const f of list(dir)) {
                        if (!mine(f)) continue;
                        const file = path.join(dir, f);
                        const mt = statMtime(file);
                        if (mt !== null && mt > bestAt) {
                            bestAt = mt;
                            best = file;
                        }
                    }
                }
            }
        }
    }
    return best;
}

export function hasLivePendingSubagents(
    _agent: string,
    sessionFile: string,
    pending: PendingSubagent[],
    nowMs: number,
    opts: SubagentCheckOpts = {}
): boolean {
    if (pending.length === 0) return false;

    interface ClaudeMeta {
        finished: boolean;
        file: string;
    }
    let claudeLoaded = false;
    let claudeDirOk = false;
    let claudeDir = '';
    const claudeByUse = new Map<string, ClaudeMeta>();
    const claudeById = new Map<string, ClaudeMeta>();

    const loadClaudeDir = () => {
        if (claudeLoaded) return;
        claudeLoaded = true;
        if (!sessionFile) return;
        claudeDir = path.join(sessionFile.replace(/\.jsonl$/, ''), 'subagents');
        let entries: string[];
        try {
            entries = fs.readdirSync(claudeDir);
        } catch {
            return;
        }
        claudeDirOk = true;
        for (const name of entries) {
            if (!name.endsWith('.meta.json')) continue;
            let m: Record<string, any> | null = null;
            try {
                m = parseJson(fs.readFileSync(path.join(claudeDir, name), 'utf8'));
            } catch {
                continue;
            }
            if (!m) continue;
            const stem = name.slice(0, -'.meta.json'.length);
            const cm: ClaudeMeta = { finished: m.finished === true, file: path.join(claudeDir, `${stem}.jsonl`) };
            if (typeof m.toolUseId === 'string' && m.toolUseId) claudeByUse.set(m.toolUseId, cm);
            const aid = stem.startsWith('agent-') ? stem.slice('agent-'.length) : stem;
            if (aid) claudeById.set(aid, cm);
        }
    };

    const withinGrace = (launchedMs: number) => launchedMs > 0 && nowMs - launchedMs >= -5 * 60_000 && nowMs - launchedMs < SUBAGENT_LAUNCH_GRACE_MS;
    const withinStale = (atMs: number) => atMs > 0 && nowMs - atMs <= SUBAGENT_STALE_MS;

    for (const p of pending) {
        if (p.kind === 'claude_bg') {
            loadClaudeDir();
            const cm = (p.callId ? claudeByUse.get(p.callId) : undefined) ?? (p.agentId ? claudeById.get(p.agentId) : undefined);
            if (cm) {
                if (cm.finished) continue;
                const mt = statMtime(cm.file);
                if (mt !== null) {
                    if (withinStale(mt)) return true;
                    continue;
                }
                if (withinGrace(p.launchedAtMs)) return true;
                continue;
            }
            if (p.agentId && claudeDirOk) {
                const mt = statMtime(path.join(claudeDir, `agent-${p.agentId}.jsonl`));
                if (mt !== null) {
                    if (withinStale(mt)) return true;
                    continue;
                }
            }
            if (claudeDirOk) {
                if (withinGrace(p.launchedAtMs)) return true;
                continue;
            }
            if (withinStale(p.launchedAtMs)) return true;
        } else if (p.kind === 'claude_teammate') {
            if (withinStale(p.launchedAtMs)) return true;
        } else if (p.kind === 'pi') {
            if (p.sessionFile) {
                const mt = statMtime(p.sessionFile);
                if (mt !== null) {
                    if (withinStale(mt)) return true;
                    continue;
                }
                if (withinGrace(p.launchedAtMs)) return true;
                continue;
            }
            if (withinStale(p.launchedAtMs)) return true;
        } else if (p.kind === 'agy') {
            if (p.agentId && opts.agyDirs) {
                const subFile = findAgyTranscript(p.agentId, undefined, opts.agyDirs());
                if (subFile) {
                    const mt = statMtime(subFile);
                    if (mt !== null) {
                        if (!withinStale(mt)) continue;
                        if (opts.isSubagentTranscriptDone?.('agy', subFile)) continue;
                        return true;
                    }
                }
            }
            if (withinStale(p.launchedAtMs)) return true;
        } else if (p.kind === 'codex') {
            if (p.agentId && opts.codexHomes) {
                const subFile = findCodexTranscriptInHomes(p.agentId, opts.codexHomes());
                if (subFile) {
                    const mt = statMtime(subFile);
                    if (mt !== null) {
                        if (!withinStale(mt)) continue;
                        if (opts.isSubagentTranscriptDone?.('codex', subFile)) continue;
                        return true;
                    }
                }
            }
            if (withinStale(p.launchedAtMs)) return true;
        }
    }
    return false;
}
